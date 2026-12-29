/**
 * Pedidos: se crean cuando el cliente confirma (IA o asesor), se suben a Dropi y Dropi
 * devuelve los cambios de estado por webhook.
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import {
  type CheckoutState,
  type CommitmentRules,
  chosenDelivery,
  DROPI_COUNTRIES,
  type DropiCountry,
  type DropiOptions,
  decryptSecret,
  dropiOptionsSchema,
  encryptSecret,
  hasPhone,
  LOCAL_STAGES,
  type LocalDelivery,
  nationalPhone,
  nextStage,
  normPlace,
  type OrderStage,
  OWN_STOCK_STAGES,
  parseQuantity,
  splitName,
  stageFromDropi,
} from "@chatea/shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  type DropiApi,
  type DropiCity,
  DropiClient,
  type DropiDepartment,
  DropiError,
  type DropiFingerprint,
  type DropiOrderSummary,
  guideUrlFrom,
} from "../dropi/client.js";
import { DropiMcpClient, type McpTokens } from "../dropi/mcp.js";
import { type FullProduct, loadProduct } from "../services/catalog.js";
import { advanceLead, syncLeadFromOrder } from "../services/leads.js";
import { loadStore, reserveForOrder, stageForDelivery } from "../services/store.js";
import { attachToLatestConversation, hasOpenOrder, linkOrder, pendingOrderOf } from "./link.js";
import { parkedPackagesFor } from "./reassign.js";

const {
  orders,
  orderEvents,
  integrations,
  conversations,
  contacts,
  tenantSettings,
  dropiRoutes,
  dropiPlaces,
} = schema;
type OrderCustomer = schema.OrderCustomer;
type OrderItem = schema.OrderItem;
type OrderRisk = schema.OrderRisk;

export interface DropiDeps {
  db: Database;
  encryptionKey: string;
  /** fetch hacia Dropi (inyectable en pruebas). */
  fetchImpl?: typeof fetch;
  /** Se llama cuando un pedido queda subido a Dropi (aviso «Pedido creado» al cliente). */
  onUploaded?: (tenantId: string, orderId: string) => Promise<unknown>;
}

/** token = API de integraciones (token pegado); mcp = cuenta Dropi autorizada por OAuth. */
export type DropiMode = "token" | "mcp";

export interface DropiConfig {
  mode: DropiMode;
  token: string;
  mcp?: McpTokens;
  country: DropiCountry;
  options: DropiOptions;
  /** La autorización MCP dejó de servir: hay que «Volver a autorizar». */
  authError?: string;
}

export function readDropiConfig(enc: string, key: string): DropiConfig {
  const raw = JSON.parse(decryptSecret(enc, key)) as Partial<DropiConfig>;
  return {
    mode: raw.mode === "mcp" ? "mcp" : "token",
    token: raw.token ?? "",
    mcp: raw.mcp,
    authError: raw.authError,
    country: (raw.country ?? "EC") as DropiCountry,
    options: dropiOptionsSchema.parse(raw.options ?? {}),
  };
}

export function writeDropiConfig(cfg: DropiConfig, key: string) {
  return encryptSecret(JSON.stringify(cfg), key);
}

/** Cliente según el modo; en MCP los tokens renovados se guardan cifrados en la integración. */
/**
 * Clientes MCP vivos por tienda y autorización: reutilizan la sesión con Dropi entre turnos
 * (abrir sesión en cada respuesta sumaba segundos). Al renovarse los tokens cambia la clave.
 */
const mcpClients = new Map<string, { at: number; client: DropiApi }>();
const MCP_CLIENT_TTL = 15 * 60_000;

export function dropiClient(deps: DropiDeps, tenantId: string, config: DropiConfig): DropiApi {
  if (config.mode === "mcp" && config.mcp) {
    const key = `${tenantId}|${config.mcp.refreshToken || config.mcp.accessToken}`;
    const hit = mcpClients.get(key);
    // En pruebas (fetch inyectado) no se reutiliza, para que cada caso sea independiente.
    if (hit && !deps.fetchImpl && Date.now() - hit.at < MCP_CLIENT_TTL) return hit.client;
    for (const [k, v] of mcpClients)
      if (k.startsWith(`${tenantId}|`) || Date.now() - v.at > MCP_CLIENT_TTL) mcpClients.delete(k);
    const client = newMcpClient(deps, tenantId, config);
    if (!deps.fetchImpl) mcpClients.set(key, { at: Date.now(), client });
    return client;
  }
  return new DropiClient(config.token, config.country, deps.fetchImpl);
}

/** Olvida el cliente MCP de la tienda (autorización perdida o reconexión). */
export function forgetDropiClient(tenantId: string) {
  for (const k of mcpClients.keys()) if (k.startsWith(`${tenantId}|`)) mcpClients.delete(k);
}

function newMcpClient(deps: DropiDeps, tenantId: string, config: DropiConfig): DropiApi {
  const mcp = config.mcp as McpTokens;
  return new DropiMcpClient(
    mcp,
    config.country,
    async (fresh) => {
      const configEnc = writeDropiConfig(
        { ...config, mcp: fresh, authError: undefined },
        deps.encryptionKey,
      );
      await withTenant(deps.db, tenantId, (tx) =>
        tx.update(integrations).set({ configEnc }).where(eq(integrations.kind, "dropi")),
      );
    },
    deps.fetchImpl,
    async (authError) => {
      forgetDropiClient(tenantId);
      const configEnc = writeDropiConfig({ ...config, authError }, deps.encryptionKey);
      await withTenant(deps.db, tenantId, (tx) =>
        tx.update(integrations).set({ configEnc }).where(eq(integrations.kind, "dropi")),
      );
    },
  );
}

export async function loadDropi(deps: DropiDeps, tenantId: string) {
  const [row] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.kind, "dropi")),
  );
  if (row?.status !== "active") return null;
  const config = readDropiConfig(row.configEnc, deps.encryptionKey);
  return { config, client: dropiClient(deps, tenantId, config) };
}

// ---------- Provincias y ciudades: catálogo local (no se consulta Dropi en cada mensaje) ----------

interface PlaceSet {
  at: number;
  departments: DropiDepartment[];
  cities: DropiCity[];
}
/** En memoria por país; respaldo en la tabla dropi_places (compartida por las tiendas). */
const placeSets = new Map<string, PlaceSet>();
const loadingPlaces = new Map<string, Promise<PlaceSet>>();
const PLACES_MEMORY_TTL = 12 * 3600_000;
/** El catálogo guardado se vuelve a cargar de Dropi una vez al mes. */
const PLACES_REFRESH_MS = 30 * 86400_000;

async function savePlaces(db: Database, country: string, p: Omit<PlaceSet, "at">) {
  const rows = [
    ...p.departments.map((d) => ({
      country,
      kind: "department",
      id: d.id,
      name: d.name,
      departmentId: null,
      code: d.code,
      zipCode: "",
    })),
    ...p.cities.map((c) => ({
      country,
      kind: "city",
      id: c.id,
      name: c.name,
      departmentId: c.departmentId,
      code: c.codDane,
      zipCode: c.zipCode ?? "",
    })),
  ];
  for (let k = 0; k < rows.length; k += 500)
    await db
      .insert(dropiPlaces)
      .values(rows.slice(k, k + 500))
      .onConflictDoUpdate({
        target: [dropiPlaces.country, dropiPlaces.kind, dropiPlaces.id],
        set: {
          name: sql`excluded.name`,
          departmentId: sql`excluded.department_id`,
          code: sql`excluded.code`,
          zipCode: sql`excluded.zip_code`,
          updatedAt: new Date(),
        },
      });
}

async function fetchPlaces(client: DropiApi, rateType: string) {
  const [departments, cities] = await Promise.all([
    client.departments(),
    client.allCities(rateType),
  ]);
  return { departments, cities };
}

/** Provincias y ciudades del país: memoria → base de datos → Dropi (una sola vez). */
async function placesOf(client: DropiApi, rateType: string, db?: Database): Promise<PlaceSet> {
  const key = client.placesKey;
  const mem = placeSets.get(key);
  if (mem && Date.now() - mem.at < PLACES_MEMORY_TTL) return mem;
  const pending = loadingPlaces.get(key);
  if (pending) return pending;
  const load = (async () => {
    if (db) {
      const rows = await db.select().from(dropiPlaces).where(eq(dropiPlaces.country, key));
      const cities = rows.filter((r) => r.kind === "city");
      if (cities.length) {
        const set: PlaceSet = {
          at: Date.now(),
          departments: rows
            .filter((r) => r.kind === "department")
            .map((r) => ({ id: r.id, name: r.name, code: r.code })),
          cities: cities.map((r) => ({
            id: r.id,
            name: r.name,
            departmentId: r.departmentId,
            codDane: r.code,
            zipCode: r.zipCode,
          })),
        };
        // Viejo: se renueva en segundo plano, sin hacer esperar al cliente.
        const oldest = Math.min(...rows.map((r) => r.updatedAt.getTime()));
        if (Date.now() - oldest > PLACES_REFRESH_MS)
          void fetchPlaces(client, rateType)
            .then((fresh) => savePlaces(db, key, fresh))
            .catch(() => null);
        return set;
      }
    }
    const fresh = await fetchPlaces(client, rateType);
    if (db && fresh.cities.length) await savePlaces(db, key, fresh).catch(() => null);
    return { at: Date.now(), ...fresh };
  })();
  loadingPlaces.set(key, load);
  try {
    const set = await load;
    placeSets.set(key, set);
    return set;
  } finally {
    loadingPlaces.delete(key);
  }
}

/**
 * Provincias y ciudades de Dropi para los selectores del panel (ciudad depende de
 * la provincia). null si la tienda no tiene Dropi conectado.
 */
export async function listPlaces(deps: DropiDeps, tenantId: string) {
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const dropi = await loadDropi(deps, tenantId);
  if (dropi) {
    const set = await placesOf(dropi.client, dropi.config.options.rateType, deps.db);
    return {
      departments: set.departments.map((d) => ({ id: d.id, name: d.name })).sort(byName),
      cities: set.cities
        .map((c) => ({ id: c.id, name: c.name, departmentId: c.departmentId }))
        .sort(byName),
    };
  }
  // Sin Dropi conectado: el catálogo del país que ya guardó otra tienda (es el mismo de Dropi).
  const [settings] = await withTenant(deps.db, tenantId, (tx) => tx.select().from(tenantSettings));
  const rows = await deps.db
    .select()
    .from(dropiPlaces)
    .where(eq(dropiPlaces.country, settings?.country || "EC"));
  if (!rows.some((r) => r.kind === "city")) return null;
  return {
    departments: rows
      .filter((r) => r.kind === "department")
      .map((r) => ({ id: r.id, name: r.name }))
      .sort(byName),
    cities: rows
      .filter((r) => r.kind === "city")
      .map((r) => ({ id: r.id, name: r.name, departmentId: r.departmentId }))
      .sort(byName),
  };
}

const matchCity = (q: string) => (c: DropiCity) => {
  const n = normPlace(c.name);
  return n.includes(q) || q.startsWith(`${n} `);
};

export type PlaceResult =
  | {
      ok: true;
      city: string;
      department: string;
      cityId?: number;
      zipCode?: string;
      daneCode?: string;
    }
  | { ok: false; reason: string; options?: string[] };

/** Valida ciudad (y provincia) contra la cobertura de Dropi; devuelve los nombres como los escribe Dropi. */
export async function resolvePlace(
  client: DropiApi,
  rateType: string,
  ciudad: string,
  provincia?: string,
  db?: Database,
): Promise<PlaceResult> {
  const c = normPlace(ciudad);
  if (!c) return { ok: false, reason: "Falta la ciudad." };
  const places = await placesOf(client, rateType, db);
  const departments = places.departments;
  const pv = provincia ? normPlace(provincia) : "";
  const dept = pv
    ? (departments.find((d) => normPlace(d.name) === pv) ??
      departments.find((d) => normPlace(d.name).startsWith(pv) || pv.startsWith(normPlace(d.name))))
    : undefined;
  const depName = (id: number | null) => departments.find((d) => d.id === id)?.name ?? "";
  const inDept = (x: DropiCity) => !dept || x.departmentId === dept.id;
  let all = places.cities.filter((x) => inDept(x) && matchCity(c)(x));
  if (!all.length) {
    // Ciudad que el catálogo no tiene: se pregunta a Dropi y se aprende para la próxima.
    all = await client.searchCities(ciudad, rateType, dept?.id);
    const known = new Set(places.cities.map((x) => x.id));
    const nuevas = all.filter((x) => !known.has(x.id));
    if (nuevas.length) {
      places.cities.push(...nuevas);
      if (db)
        await savePlaces(db, client.placesKey, { departments: [], cities: nuevas }).catch(
          () => null,
        );
    }
  }
  let hits = all.filter((x) => normPlace(x.name) === c);
  if (!hits.length)
    hits = all.filter(
      (x) => normPlace(x.name).startsWith(c) || c.startsWith(`${normPlace(x.name)} `),
    );
  if (!hits.length)
    return {
      ok: false,
      reason: `Dropi no tiene cobertura registrada para «${ciudad}»${dept ? ` en ${dept.name}` : ""}.`,
    };
  const byDept = new Map(hits.map((h) => [h.departmentId, h]));
  if (byDept.size > 1)
    return {
      ok: false,
      reason: `Hay varias ciudades «${ciudad}»: indica la provincia.`,
      options: [...byDept.values()]
        .map((h) => `${h.name} (${depName(h.departmentId)})`)
        .slice(0, 8),
    };
  const hit = hits[0] as DropiCity;
  return {
    ok: true,
    city: hit.name,
    department: depName(hit.departmentId),
    cityId: hit.id,
    zipCode: hit.zipCode ?? "",
    daneCode: hit.codDane,
  };
}

// ---------- Huella del comprador (pedidos de la tienda en Dropi) ----------

const historyCache = new Map<string, { at: number; list: { phone: string; status: string }[] }>();
const HISTORY_TTL = 10 * 60_000;
const HISTORY_MAX = 1000;

export async function buyerHistory(client: DropiApi, phone: string) {
  let h = historyCache.get(client.key);
  if (!h || Date.now() - h.at > HISTORY_TTL) {
    const list: { phone: string; status: string }[] = [];
    for (let start = 0; start < HISTORY_MAX; start += 100) {
      const page = await client.listOrders(start, 100);
      list.push(...page.map((o) => ({ phone: o.phone, status: o.status })));
      if (page.length < 100) break;
    }
    h = { at: Date.now(), list };
    historyCache.set(client.key, h);
  }
  const tail = phone.replace(/\D/g, "").slice(-9);
  const mine = h.list.filter((o) => tail && o.phone.replace(/\D/g, "").slice(-9) === tail);
  const stages = mine.map((o) => stageFromDropi(o.status));
  const delivered = stages.filter((s) => s === "entregado").length;
  const returned = stages.filter((s) => s === "devolucion").length;
  const cancelled = stages.filter((s) => s === "cancelado").length;
  const finished = delivered + returned;
  return {
    orders: mine.length,
    delivered,
    returned,
    cancelled,
    deliveryRate: finished ? Math.round((delivered / finished) * 100) : null,
  };
}

export function evaluateRisk(
  h: Omit<OrderRisk, "blocked" | "reason">,
  rules: DropiOptions["risk"],
): OrderRisk {
  if (!rules.enabled) return { ...h, blocked: false };
  const finished = h.delivered + h.returned;
  if (finished >= rules.minOrders && (h.deliveryRate ?? 100) < rules.minDeliveryRate)
    return {
      ...h,
      blocked: true,
      reason: `Recibe el ${h.deliveryRate}% de sus pedidos (${h.delivered} de ${finished}); el mínimo es ${rules.minDeliveryRate}%.`,
    };
  return { ...h, blocked: false };
}

/**
 * Huella global de Dropi (MCP). Sin pedidos finalizados (ambas probabilidades en 0) no hay
 * datos suficientes: nunca bloquea.
 */
export function evaluateGlobalRisk(f: DropiFingerprint, rules: DropiOptions["risk"]): OrderRisk {
  const base: OrderRisk = {
    orders: 0,
    delivered: 0,
    returned: 0,
    cancelled: 0,
    deliveryRate: f.deliveryProbability,
    blocked: false,
    source: "dropi_global",
    buyerType: f.buyerType,
    riskLabel: f.riskLabel,
    returnRate: f.returnProbability,
  };
  const hasData = (f.deliveryProbability ?? 0) > 0 || (f.returnProbability ?? 0) > 0;
  if (!rules.enabled || !f.found || !hasData) return base;
  if ((f.deliveryProbability ?? 100) < rules.minDeliveryRate)
    return {
      ...base,
      blocked: true,
      reason: `Según la huella de Dropi recibe el ${f.deliveryProbability}% de sus pedidos (${f.riskLabel || f.buyerType}); el mínimo es ${rules.minDeliveryRate}%.`,
    };
  return base;
}

/** Riesgo del comprador: huella global si la conexión es MCP; si no, historial de la tienda. */
export async function buyerRisk(client: DropiApi, phone: string, rules: DropiOptions["risk"]) {
  if (client.fingerprint) return evaluateGlobalRisk(await client.fingerprint(phone), rules);
  return evaluateRisk(await buyerHistory(client, phone), rules);
}

/** Cliente con pocas entregas según su huella, para pedirle compromiso de recibir el pedido. */
export interface LowDelivery {
  /** % de pedidos que recibe. */
  deliveryRate: number;
  /** % de devoluciones (huella de Dropi; null con el historial de la tienda). */
  returnRate: number | null;
  /** Etiqueta de Dropi («Riesgo alto», «Comprador frecuente»…) o "". */
  label: string;
}

/**
 * ¿Hay que pedirle compromiso de entrega? Huella global de Dropi (MCP) o, por token, su
 * historial en la tienda (desde 2 pedidos finalizados). Sin datos nunca se activa.
 */
export async function lowDeliveryBuyer(
  client: DropiApi,
  phone: string,
  rules: CommitmentRules,
): Promise<LowDelivery | null> {
  if (!rules.enabled) return null;
  if (client.fingerprint) {
    const f = await client.fingerprint(phone);
    const hasData = (f.deliveryProbability ?? 0) > 0 || (f.returnProbability ?? 0) > 0;
    if (!f.found || !hasData) return null;
    const rate = f.deliveryProbability ?? 0;
    return rate < rules.maxDeliveryRate
      ? { deliveryRate: rate, returnRate: f.returnProbability, label: f.riskLabel || f.buyerType }
      : null;
  }
  const h = await buyerHistory(client, phone);
  if (h.delivered + h.returned < 2 || h.deliveryRate == null) return null;
  return h.deliveryRate < rules.maxDeliveryRate
    ? { deliveryRate: h.deliveryRate, returnRate: null, label: "" }
    : null;
}

// ---------- Pedido duplicado en Dropi (mismo teléfono, últimos días) ----------

const INACTIVE = /CANCELAD|RECHAZAD|DEVOLUCI|DEVUELT|ANULAD/;
const dupCache = new Map<string, { at: number; list: DropiOrderSummary[] }>();
const DUP_TTL = 90_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Pedido ACTIVO en Dropi con ese teléfono en los últimos `days` días (como el bot de ventas). */
export async function findDuplicate(client: DropiApi, phone: string, days: number) {
  const tail = phone.replace(/\D/g, "").slice(-9);
  if (tail.length < 9 || days <= 0) return null;
  const key = `${client.key}|${days}`;
  let c = dupCache.get(key);
  if (!c || Date.now() - c.at > DUP_TTL) {
    const now = new Date();
    const range = {
      from: ymd(new Date(now.getTime() - days * 86400_000)),
      until: ymd(new Date(now.getTime() + 86400_000)),
    };
    const list: DropiOrderSummary[] = [];
    for (let page = 0; page < 5; page++) {
      const batch = await client.listOrders(page * 100, 100, range);
      list.push(...batch);
      if (batch.length < 100) break;
    }
    c = { at: Date.now(), list };
    dupCache.set(key, c);
  }
  const since = Date.now() - days * 86400_000;
  return (
    c.list.find((o) => {
      if (o.phone.replace(/\D/g, "").slice(-9) !== tail) return false;
      if (INACTIVE.test(o.status.toUpperCase())) return false;
      // El token no filtra por fecha: sin fecha legible no se puede afirmar que es reciente.
      if (client.mode === "token") {
        const t = Date.parse(o.createdAt);
        return Number.isFinite(t) && t >= since;
      }
      return true;
    }) ?? null
  );
}

export const forgetDuplicates = (client: DropiApi) => {
  for (const k of dupCache.keys()) if (k.startsWith(`${client.key}|`)) dupCache.delete(k);
};

// ---------- Crear pedido desde la conversación ----------

export class OrderError extends Error {}

/** Etapas en las que el pedido sigue vivo (para no duplicarlo). */
export const ORDER_OPEN: OrderStage[] = [
  "pendiente_subida",
  "revision",
  "error_subida",
  "por_confirmar",
  "confirmado",
  "guia_generada",
  "en_transito",
  "en_oficina",
  "novedad",
  // Inventario propio: apartado en el local, por entregar a domicilio o por enviar a agencia.
  ...OWN_STOCK_STAGES,
];

/**
 * Precio de una línea: la oferta por esa cantidad si existe; si no, el precio de la
 * variante (o del producto) por la cantidad.
 */
export function priceLine(product: FullProduct, quantity: number, variantName?: string) {
  const offer = product.offers.find((o) => o.quantity === quantity);
  const wanted = normPlace(variantName ?? "");
  const variant = wanted
    ? (product.variants.find((v) => normPlace(v.name) === wanted) ??
      product.variants.find((v) => normPlace(v.name).includes(wanted)))
    : undefined;
  const unit = Number(variant?.price ?? product.price);
  return { total: offer ? Number(offer.totalPrice) : unit * quantity, variant, offer };
}

/**
 * Cantidad de lo que anotó la IA («2», «oferta 3 por $40», «la de 35»): si el número no es
 * la cantidad de una oferta pero sí su precio total, gana esa oferta.
 */
export function quantityFor(product: FullProduct, text: string | undefined) {
  const q = parseQuantity(text);
  const nums = [...(text ?? "").matchAll(/\d+(?:[.,]\d+)?/g)].map((m) =>
    Number(m[0].replace(",", ".")),
  );
  // Si nombra el precio de una oferta («1 promo 2x39», «la de 39»), gana esa oferta aunque
  // el primer número coincida con otra (antes «1 promo 2x39» subía 1 unidad).
  const byPrice =
    product.offers.find((o) => o.quantity > 1 && nums.includes(Number(o.totalPrice))) ??
    product.offers.find((o) => nums.includes(Number(o.totalPrice)));
  if (byPrice && (byPrice.quantity > 1 || !product.offers.some((o) => o.quantity === q)))
    return byPrice.quantity;
  return q;
}

/**
 * Línea del pedido. Si la oferta tiene su propio ID en Dropi (combo «3 drenajes»), a Dropi
 * se sube 1 unidad de ese ID al precio total; si no, el ID del producto con la cantidad.
 * Si la oferta es compuesta (productos adicionales de Dropi), esos se suben también, cada uno
 * a su precio declarado, y la línea principal se lleva el resto del total.
 */
export function orderLine(
  product: FullProduct,
  quantity: number,
  variantName?: string,
  /** Entrega a domicilio: se suma el recargo de la oferta (en agencia no). */
  home = false,
): { line: OrderItem; total: number } {
  const priced = priceLine(product, quantity, variantName);
  const { variant, offer } = priced;
  const fee = home ? Number(offer?.homeDeliveryFee ?? 0) : 0;
  const total = priced.total + Math.max(fee, 0);
  // Si en la oferta pusieron el mismo ID del producto, no es un combo propio: se sube la
  // cantidad real (antes subía 1 unidad aunque el cliente llevara 2).
  const offerId = offer?.dropiProductId?.trim();
  const comboId = offerId && offerId !== product.dropiProductId?.trim() ? offerId : undefined;
  // Oferta compuesta: los adicionales se declaran a su precio y la línea principal se
  // lleva el resto, para que en Dropi el pedido sume lo mismo que paga el cliente.
  const extras = (offer?.dropiExtras ?? []).filter((e) => e.dropiProductId?.trim());
  const extrasTotal = extras.reduce((s, e) => s + Number(e.price) * e.quantity, 0);
  const mainTotal = total - extrasTotal;
  const dropiLine = comboId
    ? { dropiQuantity: 1, dropiPrice: mainTotal.toFixed(2) }
    : extras.length
      ? { dropiQuantity: quantity, dropiPrice: (mainTotal / quantity).toFixed(2) }
      : {};
  return {
    total,
    line: {
      productId: product.id,
      name: product.name,
      quantity,
      unitPrice: (total / quantity).toFixed(2),
      dropiProductId: comboId || product.dropiProductId,
      dropiVariationId: comboId ? null : (variant?.dropiVariationId ?? null),
      variant: variant?.name ?? variantName,
      ...dropiLine,
      ...(extras.length
        ? {
            dropiExtras: extras.map((e) => ({
              dropiProductId: e.dropiProductId.trim(),
              dropiVariationId: e.dropiVariationId ?? null,
              quantity: e.quantity,
              price: Number(e.price).toFixed(2),
            })),
          }
        : {}),
    },
  };
}

/** Crea (o devuelve el ya existente) pedido de una conversación con su checkout. */
export async function createOrderFromConversation(
  db: Database,
  tenantId: string,
  conversationId: string,
  opts: { source: "ia" | "humano"; checkout?: CheckoutState },
) {
  return withTenant(db, tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.conversationId, conversationId), inArray(orders.stage, ORDER_OPEN)));
    if (existing) return { order: existing, created: false };
    const [row] = await tx
      .select({ conv: conversations, contact: contacts })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, conversationId));
    if (!row) throw new OrderError("La conversación no existe.");
    const st = (opts.checkout ?? row.conv.checkoutState ?? {}) as CheckoutState;
    if (!row.conv.productId) throw new OrderError("La conversación no tiene producto asignado.");
    const product = await loadProduct(tx, row.conv.productId);
    if (!product) throw new OrderError("El producto ya no existe.");
    const [settings] = await tx.select().from(tenantSettings);
    // Inventario propio: no va a Dropi; nace apartado, por entregar o por enviar.
    const own = settings?.inventoryMode === "propio";
    const store = own ? await loadStore(tx) : null;
    const entrega = store ? chosenDelivery(st, store.delivery) : undefined;

    const quantity = quantityFor(product, st.cantidad);
    const built = orderLine(product, quantity, st.variante, own ? false : !st.agencia?.trim());
    const { line } = built;
    // Envío con costo fijo de la tienda (domicilio o agencia).
    const shipping =
      store && entrega && entrega !== "local" && store.delivery.costoEnvio
        ? Number(store.delivery.costoEnvio)
        : 0;
    const total = built.total + shipping;
    const customer: OrderCustomer = {
      ...splitName(st.nombre ?? row.contact.name ?? row.contact.profileName ?? ""),
      // Sin indicativo ni 0 (EC: 997294495), como lo guarda Dropi: el WhatsApp llega con 593.
      telefono: nationalPhone(
        // Messenger / Instagram: el contacto no tiene teléfono (vale solo el que dio el cliente).
        (st.telefono ?? "").replace(/\D/g, "") ||
          (hasPhone(row.contact.phone) ? row.contact.phone : ""),
        countryOf(settings),
      ),
      provincia: st.provincia ?? "",
      ciudad: st.ciudad ?? "",
      // Retiro en agencia: la dirección del pedido es la de la agencia (formato de guía).
      direccion: st.direccion?.trim() || st.agencia?.trim() || "",
      referencia: st.referencia ?? "",
      ...(st.agencia ? { agencia: st.agencia } : {}),
    };
    const items: OrderItem[] = [line];
    const [order] = await tx
      .insert(orders)
      .values({
        contactId: row.contact.id,
        conversationId,
        productId: product.id,
        source: opts.source,
        customer,
        items,
        total: total.toFixed(2),
        ...(own
          ? {
              stage: stageForDelivery(entrega),
              shippingCost: shipping ? shipping.toFixed(2) : null,
            }
          : {}),
        currency: product.currency || settings?.currency || "USD",
        notes: [
          own && entrega === "local" && "RETIRO EN EL LOCAL",
          own && entrega === "domicilio" && "ENVÍO A DOMICILIO",
          st.agencia && `RETIRO EN AGENCIA: ${st.agencia.split("---")[0]}`,
          st.cantidad && `Oferta: ${st.cantidad}`,
          st.notas,
        ]
          .filter(Boolean)
          .join(" · "),
      })
      .returning();
    if (!order) throw new OrderError("No se pudo crear el pedido.");
    if (own) await reserveForOrder(tx, order);
    // Pedido = lead ganado (aunque estuviera perdido: el cliente volvió y compró).
    await advanceLead(tx, conversationId, "ganado", { force: true });
    // Con pedido la venta está cerrada: no más recordatorios de venta para esta conversación.
    if (st.etapa !== "confirmado")
      await tx
        .update(conversations)
        .set({
          checkoutState: sql`coalesce(${conversations.checkoutState}, '{}'::jsonb) || '{"etapa":"confirmado"}'::jsonb`,
        })
        .where(eq(conversations.id, conversationId));
    await tx.insert(orderEvents).values({
      orderId: order.id,
      source: opts.source,
      stage: order.stage,
      message:
        opts.source === "ia"
          ? "La IA confirmó el pedido con el cliente."
          : "Pedido creado por un asesor.",
    });
    return { order, created: true };
  });
}

export interface ManualOrderInput {
  /** `agencia` = NOMBRE---SECTOR---DIRECCIÓN cuando retira en agencia Servientrega. */
  customer: OrderCustomer;
  items: { productId: string; quantity: number; variant?: string }[];
  /** Total cobrado al cliente; si falta se calcula con ofertas y precios del catálogo. */
  total?: number;
  rateType: "CON RECAUDO" | "SIN RECAUDO";
  notes: string;
  /** Pedido armado desde una conversación: queda ligado a ella y a su contacto. */
  conversationId?: string;
  /** Transportadora elegida a mano para domicilio (vacío = la más barata al subir). */
  carrier?: string | null;
  /** Inventario propio: cómo recibe el cliente (sin Dropi). */
  entrega?: LocalDelivery;
}

/** Transportadora que se guarda en el pedido: agencia = Servientrega; domicilio = la elegida. */
const chosenCarrier = (input: ManualOrderInput) =>
  input.customer.agencia?.trim() ? "SERVIENTREGA" : input.carrier?.trim().toUpperCase() || null;

/**
 * Productos tal como se suben a Dropi (combos = 1 unidad al precio total; ofertas compuestas
 * = la línea principal más sus productos adicionales).
 */
export const dropiProducts = (items: OrderItem[]) =>
  items.flatMap((i) => [
    {
      id: Number(i.dropiProductId),
      price: Number(i.dropiPrice ?? i.unitPrice),
      quantity: i.dropiQuantity ?? i.quantity,
      ...(i.dropiVariationId ? { variation_id: Number(i.dropiVariationId) } : {}),
    },
    ...(i.dropiExtras ?? []).map((e) => ({
      id: Number(e.dropiProductId),
      price: Number(e.price),
      quantity: e.quantity,
      ...(e.dropiVariationId ? { variation_id: Number(e.dropiVariationId) } : {}),
    })),
  ]);

export interface ShippingQuote {
  /** false = sin Dropi conectado con la cuenta (MCP): no se puede cotizar. */
  available: boolean;
  /** Motivo si no se pudo cotizar (ciudad sin cobertura, producto sin ID…). */
  message?: string;
  agencia: boolean;
  options: { carrier: string; cost: number | null; error: string; excluded: boolean }[];
  /** La que se usaría si no eligen otra. */
  recommended: string | null;
  /** Resumen de la orden (como en Dropi): productos, total y costo de proveedor. */
  summary: QuoteSummary;
}

export interface QuoteSummary {
  lines: { name: string; quantity: number; total: number }[];
  /** Lo que paga el cliente (el total del pedido). */
  total: number;
  currency: string;
  /** Costo de proveedor en Dropi de todo el pedido (null si Dropi no lo dio). */
  supplierCost: number | null;
  /** Avisos antes de subir (sin stock, precio bajo el costo). */
  warnings: string[];
}

/** Cotiza el envío de un pedido manual (antes de crearlo o de subirlo). */
export async function quoteManual(
  deps: DropiDeps,
  tenantId: string,
  input: ManualOrderInput,
): Promise<ShippingQuote> {
  const agencia = Boolean(input.customer.agencia?.trim());
  const priced = await withTenant(deps.db, tenantId, async (tx) => {
    const [settings] = await tx.select().from(tenantSettings);
    return priceManual(tx, input, settings?.currency || "USD");
  });
  const { lines } = priced;
  const round = (n: number) => Math.round(n * 100) / 100;
  const summaryLines = lines.map((l) => ({
    name: l.variant ? `${l.name} (${l.variant})` : l.name,
    quantity: l.quantity,
    total: round(Number(l.unitPrice) * l.quantity),
  }));
  // El precio unitario va redondeado (oferta 2 × 24,995 = 49,99): la diferencia de centavos
  // va a la última línea para que el resumen sume lo que se cobra.
  const last = summaryLines.at(-1);
  const diff = round(priced.total - summaryLines.reduce((s, l) => s + l.total, 0));
  if (last && Math.abs(diff) < 1) last.total = round(last.total + diff);
  const summary: QuoteSummary = {
    lines: summaryLines,
    total: round(priced.total),
    currency: priced.currency,
    supplierCost: null,
    warnings: [],
  };
  const empty = { agencia, options: [], recommended: agencia ? "SERVIENTREGA" : null, summary };
  const dropi = await loadDropi(deps, tenantId);
  const quote = dropi?.client.quote?.bind(dropi.client);
  if (!dropi || !quote)
    return {
      ...empty,
      available: false,
      message: "Para cotizar, conecta Dropi con tu cuenta (Integraciones → Dropi).",
    };
  const { client, config } = dropi;
  const sinId = lines.find((l) => !l.dropiProductId);
  if (sinId) return { ...empty, available: true, message: `«${sinId.name}» no tiene ID de Dropi.` };
  // Costo de proveedor y stock de cada línea que se sube a Dropi (en paralelo con la cotización).
  const products = dropiProducts(lines);
  const names = dropiLineNames(lines);
  const supplier = (async () => {
    if (!client.productInfo) return;
    let cost = 0;
    let known = true;
    for (const [k, p] of products.entries()) {
      const info = await client.productInfo(p.id, names[k] ?? `#${p.id}`).catch(() => null);
      if (info?.cost == null) known = false;
      else cost += info.cost * p.quantity;
      const name = info?.name || names[k] || `#${p.id}`;
      if (info?.stock != null && info.stock < p.quantity)
        summary.warnings.push(`Sin stock en Dropi: «${name}» tiene ${info.stock}.`);
      if (info?.cost != null && p.price < info.cost)
        summary.warnings.push(
          `«${name}» se vende a $${p.price.toFixed(2)} c/u, bajo su costo de proveedor ($${info.cost.toFixed(2)}).`,
        );
    }
    summary.supplierCost = known ? Math.round(cost * 100) / 100 : null;
  })();
  const place = await resolvePlace(
    client,
    input.rateType,
    input.customer.ciudad,
    input.customer.provincia,
    deps.db,
  );
  if (!place.ok || !place.cityId)
    return {
      ...empty,
      available: true,
      message: place.ok ? "Ciudad sin código en Dropi." : place.reason,
    };
  const [q] = await Promise.all([
    quote({
      cityId: place.cityId,
      zipCode: place.zipCode || null,
      daneCode: place.daneCode || undefined,
      cashOnDelivery: input.rateType === "CON RECAUDO",
      products: products.map((x) => ({
        id: x.id,
        quantity: x.quantity,
        price: x.price,
        variationId: x.variation_id,
      })),
    }),
    supplier.catch(() => null),
  ]);
  const excluded = config.options.excludedCarriers.map((x) => x.toUpperCase());
  const options = q.options
    .map((o) => ({
      carrier: o.carrier.toUpperCase(),
      cost: o.cost,
      error: o.error,
      excluded: !agencia && excluded.some((x) => o.carrier.toUpperCase().includes(x)),
    }))
    .filter((o) => !agencia || o.carrier.includes("SERVIENTREGA"))
    .sort((a, b) => (a.cost ?? Number.POSITIVE_INFINITY) - (b.cost ?? Number.POSITIVE_INFINITY));
  const recommended = agencia
    ? "SERVIENTREGA"
    : (options.find((o) => o.cost != null && !o.excluded)?.carrier ?? null);
  return { available: true, agencia, options, recommended, summary };
}

/** Líneas con el precio del catálogo (ofertas, variantes) y el total cobrado. */
async function priceManual(tx: Tx, input: ManualOrderInput, fallbackCurrency: string) {
  const lines: OrderItem[] = [];
  let sum = 0;
  let currency = fallbackCurrency;
  for (const it of input.items) {
    const product = await loadProduct(tx, it.productId);
    if (!product) throw new OrderError("Uno de los productos ya no existe.");
    const { total, line } = orderLine(
      product,
      it.quantity,
      it.variant,
      !input.customer.agencia?.trim(),
    );
    sum += total;
    currency = product.currency || currency;
    lines.push(line);
  }
  const total = input.total ?? sum;
  // Total escrito a mano: se reparte en las líneas para que Dropi reciba el mismo monto.
  if (input.total !== undefined && sum > 0)
    for (const l of lines) {
      const lineTotal = (Number(l.unitPrice) * l.quantity * total) / sum;
      l.unitPrice = ((Number(l.unitPrice) * total) / sum).toFixed(2);
      if (l.dropiExtras?.length) {
        // Los adicionales mantienen su precio declarado; el ajuste va a la línea principal.
        const extras = l.dropiExtras.reduce((s, e) => s + Number(e.price) * e.quantity, 0);
        l.dropiPrice = ((lineTotal - extras) / (l.dropiQuantity ?? l.quantity)).toFixed(2);
      } else if (l.dropiPrice) l.dropiPrice = ((Number(l.dropiPrice) * total) / sum).toFixed(2);
    }
  return { lines, total, currency };
}

const manualNotes = (input: ManualOrderInput) =>
  [
    input.customer.agencia && `RETIRO EN AGENCIA: ${input.customer.agencia.split("---")[0]}`,
    input.notes,
  ]
    .filter(Boolean)
    .join(" · ");

export const countryOf = (settings: { country?: string | null } | undefined) =>
  (settings?.country && settings.country in DROPI_COUNTRIES
    ? settings.country
    : "EC") as DropiCountry;

/**
 * Pedido ingresado a mano: desde Pedidos (llamada, local, otra red) o desde una conversación
 * con los datos que juntó el chat. Sin conversación, el contacto se crea o reutiliza por
 * teléfono para que su historial quede junto.
 */
export async function createManualOrder(db: Database, tenantId: string, input: ManualOrderInput) {
  return withTenant(db, tenantId, async (tx) => {
    const [settings] = await tx.select().from(tenantSettings);
    const country = countryOf(settings);
    const national = nationalPhone(input.customer.telefono, country);
    if (national.length < 6) throw new OrderError("El teléfono no parece válido.");
    const { lines, total, currency } = await priceManual(tx, input, settings?.currency || "USD");
    // Inventario propio: nace apartado / por entregar / por enviar y aparta el stock.
    const own = settings?.inventoryMode === "propio";
    const entrega: LocalDelivery | undefined = own
      ? (input.entrega ??
        (input.customer.agencia?.trim()
          ? "agencia"
          : input.customer.direccion?.trim()
            ? "domicilio"
            : "local"))
      : undefined;

    let contactId: string | null = null;
    if (input.conversationId) {
      const [conv] = await tx
        .select({ contactId: conversations.contactId })
        .from(conversations)
        .where(eq(conversations.id, input.conversationId));
      if (!conv) throw new OrderError("La conversación no existe.");
      const [open] = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(eq(orders.conversationId, input.conversationId), inArray(orders.stage, ORDER_OPEN)),
        );
      if (open) throw new OrderError("Esta conversación ya tiene un pedido abierto.");
      contactId = conv.contactId;
    } else {
      const name = [input.customer.nombre, input.customer.apellido].join(" ").trim();
      const [contact] = await tx
        .insert(contacts)
        .values({
          phone: DROPI_COUNTRIES[country].dial + national,
          name: name || null,
          city: input.customer.ciudad || null,
        })
        .onConflictDoUpdate({
          target: [contacts.tenantId, contacts.phone],
          set: { updatedAt: new Date() },
        })
        .returning({ id: contacts.id });
      contactId = contact?.id ?? null;
    }

    const [order] = await tx
      .insert(orders)
      .values({
        contactId,
        conversationId: input.conversationId ?? null,
        productId: lines[0]?.productId ?? null,
        source: "humano",
        customer: { ...input.customer, telefono: national },
        items: lines,
        total: total.toFixed(2),
        currency,
        rateType: input.rateType,
        notes: manualNotes(input),
        carrier: chosenCarrier(input),
        ...(own ? { stage: stageForDelivery(entrega) } : {}),
      })
      .returning();
    if (!order) throw new OrderError("No se pudo crear el pedido.");
    if (own) await reserveForOrder(tx, order);
    // Pedido = lead ganado; con pedido no siguen los recordatorios de venta. Creado fuera del
    // chat: si ese teléfono ya escribió por WhatsApp, queda en su conversación (avisos, lead).
    let conversationId: string | null = input.conversationId ?? null;
    if (conversationId) await linkOrder(tx, conversationId, order);
    else if (contactId) conversationId = await attachToLatestConversation(tx, contactId, order);
    await tx.insert(orderEvents).values({
      orderId: order.id,
      source: "humano",
      stage: order.stage,
      message: input.conversationId
        ? "Pedido creado por un asesor desde la conversación."
        : conversationId
          ? "Pedido ingresado a mano por un asesor; vinculado a la conversación de WhatsApp de ese teléfono."
          : "Pedido ingresado a mano por un asesor.",
    });
    return { ...order, conversationId };
  });
}

/**
 * Corrige un pedido que aún no está en Dropi (por subir, con error o en revisión) con los
 * mismos datos del formulario de pedido. Un pedido con error vuelve a «Por subir».
 */
export async function updateManualOrder(
  db: Database,
  tenantId: string,
  orderId: string,
  input: ManualOrderInput,
) {
  return withTenant(db, tenantId, async (tx) => {
    const [current] = await tx.select().from(orders).where(eq(orders.id, orderId));
    if (!current) throw new OrderError("El pedido no existe.");
    if (current.dropiOrderId || !LOCAL_STAGES.includes(current.stage as OrderStage))
      throw new OrderError("El pedido ya está en Dropi: los cambios se hacen allá.");
    const [settings] = await tx.select().from(tenantSettings);
    const national = nationalPhone(input.customer.telefono, countryOf(settings));
    if (national.length < 6) throw new OrderError("El teléfono no parece válido.");
    const { lines, total, currency } = await priceManual(tx, input, current.currency);
    const stage: OrderStage =
      current.stage === "error_subida" ? "pendiente_subida" : (current.stage as OrderStage);
    const [order] = await tx
      .update(orders)
      .set({
        productId: lines[0]?.productId ?? null,
        customer: { ...input.customer, telefono: national },
        items: lines,
        total: total.toFixed(2),
        currency,
        rateType: input.rateType,
        notes: manualNotes(input),
        carrier: chosenCarrier(input),
        stage,
        uploadError: null,
      })
      .where(eq(orders.id, orderId))
      .returning();
    await tx.insert(orderEvents).values({
      orderId,
      source: "humano",
      stage,
      message: "Datos del pedido corregidos por un asesor.",
    });
    return order;
  });
}

// ---------- Subir a Dropi ----------

const uploading = new Set<string>();

export type UploadResult =
  | { status: "subido"; dropiOrderId: string }
  | { status: "revision"; reason: string }
  | { status: "error"; error: string }
  | { status: "omitido"; reason: string };

/**
 * Sube un pedido local a Dropi. `force` salta la regla de riesgo (lo decide un asesor).
 * Un solo intento a la vez por pedido; nunca sube dos veces el mismo pedido.
 */
export async function uploadOrder(
  deps: DropiDeps,
  tenantId: string,
  orderId: string,
  opts: { force?: boolean; actor?: "ia" | "humano" | "sistema" } = {},
): Promise<UploadResult> {
  if (uploading.has(orderId)) return { status: "omitido", reason: "subiendo" };
  uploading.add(orderId);
  try {
    return await doUpload(deps, tenantId, orderId, opts);
  } finally {
    uploading.delete(orderId);
  }
}

async function doUpload(
  deps: DropiDeps,
  tenantId: string,
  orderId: string,
  opts: { force?: boolean; actor?: "ia" | "humano" | "sistema" },
): Promise<UploadResult> {
  const { db } = deps;
  const [order] = await withTenant(db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (!order) return { status: "omitido", reason: "no_existe" };
  if (order.dropiOrderId || !LOCAL_STAGES.includes(order.stage as OrderStage))
    return { status: "omitido", reason: "ya_subido" };

  const fail = async (error: string, stage: OrderStage = "error_subida") => {
    await withTenant(db, tenantId, async (tx) => {
      await tx
        .update(orders)
        .set({ stage, uploadError: error, uploadAttempts: order.uploadAttempts + 1 })
        .where(eq(orders.id, orderId));
      await tx.insert(orderEvents).values({ orderId, source: "sistema", stage, message: error });
    });
    return { status: "error" as const, error };
  };

  const dropi = await loadDropi(deps, tenantId);
  if (!dropi) return fail("Dropi no está conectado (Integraciones → Dropi).", "pendiente_subida");
  const { client, config } = dropi;

  const item = order.items[0];
  if (!item?.dropiProductId)
    return fail(
      `El producto «${item?.name ?? "?"}» no tiene ID de Dropi (Catálogo → producto → ID en Dropi).`,
    );
  const c = order.customer;
  const missing = [
    !c.nombre && "nombre",
    !c.ciudad && "ciudad",
    !c.direccion && !c.agencia && "dirección",
    !c.telefono && "teléfono",
  ].filter(Boolean);
  if (missing.length) return fail(`Faltan datos del cliente: ${missing.join(", ")}.`);

  // Hay un paquete igual parado en esa agencia (el cliente no retira): mejor usar ese que
  // enviar otro. Queda en «Revisar» para que un asesor lo reasigne o lo suba igual.
  if (!opts.force && c.agencia && config.options.reuseAgencyDays > 0) {
    const reason = await withTenant(db, tenantId, async (tx) => {
      const [p] = await parkedPackagesFor(tx, order, config.options.reuseAgencyDays);
      if (!p) return null;
      const why = `hay un paquete igual parado en ${p.agencyName} hace ${p.days} días (pedido de ${p.name}${p.trackingCode ? `, guía ${p.trackingCode}` : ""}). ${p.transfer ? "Es otra agencia de la misma provincia: úsalo pidiendo a Servientrega el traslado, o súbelo igual." : "Úsalo para este pedido o súbelo igual."}`;
      await tx
        .update(orders)
        .set({ stage: "revision", uploadError: why })
        .where(eq(orders.id, orderId));
      await tx.insert(orderEvents).values({
        orderId,
        source: "sistema",
        stage: "revision",
        message: `No se subió: ${why}`,
        payload: { paqueteParado: p.orderId },
      });
      return why;
    });
    if (reason) return { status: "revision", reason };
  }

  try {
    const rateType = order.rateType || config.options.rateType;
    const place = await resolvePlace(client, rateType, c.ciudad, c.provincia, db);
    if (!place.ok)
      return fail(
        place.options?.length
          ? `${place.reason} Opciones: ${place.options.join(", ")}`
          : place.reason,
      );

    // No se sube: queda en «Revisar» para que un dueño o administrador decida.
    const hold = async (reason: string, extra: Partial<typeof orders.$inferInsert> = {}) => {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(orders)
          .set({ stage: "revision", uploadError: reason, ...extra })
          .where(eq(orders.id, orderId));
        await tx.insert(orderEvents).values({
          orderId,
          source: "sistema",
          stage: "revision",
          message: `No se subió: ${reason}`,
        });
      });
      return { status: "revision" as const, reason };
    };

    // Huella del comprador (después de validar la ciudad).
    let risk: OrderRisk | null = null;
    if (config.options.risk.enabled) {
      risk = await buyerRisk(client, c.telefono, config.options.risk);
      if (risk.blocked && !opts.force) return hold(`riesgo — ${risk.reason ?? ""}`, { risk });
    }

    // Ya hay un pedido activo con este teléfono en Dropi (doble confirmación, otro chat…).
    if (!opts.force && config.options.duplicateDays > 0) {
      const dup = await findDuplicate(client, c.telefono, config.options.duplicateDays).catch(
        () => null,
      );
      if (dup)
        return hold(
          `ya existe en Dropi el pedido #${dup.id} (${dup.status || "activo"}) con este teléfono.`,
        );
    }

    const products = dropiProducts(order.items);

    // Stock y costo de proveedor: Dropi rechaza vender por debajo del costo. El costo se guarda
    // siempre (con el envío da la ganancia del pedido), aunque no se revise el stock.
    let supplierCost: string | null = null;
    if (client.productInfo) {
      const names = dropiLineNames(order.items);
      let cost = 0;
      let known = true;
      for (const [k, p] of products.entries()) {
        const name = names[k] ?? `#${p.id}`;
        const info = await client.productInfo(p.id, name).catch(() => null);
        if (info?.cost == null) known = false;
        else cost += info.cost * p.quantity;
        if (!info || !config.options.checkStock) continue;
        if (info.stock != null && info.stock < p.quantity)
          return fail(
            `Sin stock en Dropi: «${info.name || name}» tiene ${info.stock} y el pedido lleva ${p.quantity}.`,
          );
        if (info.cost != null && p.price < info.cost)
          return fail(
            `El precio de «${info.name || name}» ($${p.price.toFixed(2)} c/u) es menor a su costo de proveedor en Dropi ($${info.cost.toFixed(2)}). Ajusta la oferta.`,
          );
      }
      if (known && products.length) supplierCost = cost.toFixed(2);
    }

    // Cotización: confirma cobertura y costo de envío antes de crear (como el bot de ventas).
    let shippingCost: string | null = null;
    /** A domicilio: la transportadora más barata que cotizó (sin las excluidas). */
    // Elegida a mano antes de subir (pedido manual o corregido): se respeta.
    const manual = !c.agencia && order.carrier ? order.carrier.toUpperCase() : "";
    let carrier: string | null = c.agencia ? "SERVIENTREGA" : manual || null;
    if ((config.options.quoteBeforeUpload || !c.agencia) && client.quote && place.cityId) {
      const q = await client
        .quote({
          cityId: place.cityId,
          zipCode: place.zipCode || null,
          daneCode: place.daneCode || undefined,
          cashOnDelivery: rateType === "CON RECAUDO",
          products: products.map((x) => ({
            id: x.id,
            quantity: x.quantity,
            price: x.price,
            variationId: x.variation_id,
          })),
        })
        .catch(() => null); // la cotización no responde: no se bloquea la venta
      if (q?.options.length) {
        const excluded = config.options.excludedCarriers.map((x) => x.toUpperCase());
        const ok = q.options.filter(
          (o) =>
            o.cost != null &&
            (Boolean(c.agencia) || !excluded.some((x) => o.carrier.toUpperCase().includes(x))),
        );
        const want = c.agencia ? "SERVIENTREGA" : manual;
        const pick = want
          ? q.options.find((o) => o.carrier.toUpperCase().includes(want))
          : ok.sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0))[0];
        if (want && (!pick || pick.cost == null))
          return fail(
            `${want} no cotiza este envío${pick?.error ? `: ${pick.error}` : " (no aparece en la cotización)"}.${manual ? " Elige otra transportadora en el pedido." : ""}`,
          );
        if (!want && !ok.length && config.options.quoteBeforeUpload)
          return fail(
            `Ninguna transportadora pudo cotizar este envío: ${q.options
              .map((o) => `${o.carrier} — ${o.error || "sin motivo"}`)
              .join("; ")}`.slice(0, 400),
          );
        if (pick?.cost != null) shippingCost = pick.cost.toFixed(2);
        if (!want && pick?.carrier) carrier = pick.carrier;
      }
    }

    // Retiro en agencia sin cotizar antes: se cotiza solo para conocer el envío (la ganancia);
    // si no responde, el pedido se sube igual.
    if (!shippingCost && c.agencia && client.quote && place.cityId) {
      const q = await client
        .quote({
          cityId: place.cityId,
          zipCode: place.zipCode || null,
          daneCode: place.daneCode || undefined,
          cashOnDelivery: rateType === "CON RECAUDO",
          products: products.map((x) => ({
            id: x.id,
            quantity: x.quantity,
            price: x.price,
            variationId: x.variation_id,
          })),
        })
        .catch(() => null);
      const pick = q?.options.find((o) => o.carrier.toUpperCase().includes("SERVIENTREGA"));
      if (pick?.cost != null) shippingCost = pick.cost.toFixed(2);
    }

    const created = await client.createOrder({
      total_order: Number(order.total),
      notes: [order.notes, `Pedido Selichat ${order.id.slice(0, 8)}`].filter(Boolean).join(" · "),
      name: c.nombre,
      surname: c.apellido || ".",
      dir: c.agencia
        ? c.agencia.includes("---")
          ? c.agencia // NOMBRE---SECTOR---DIRECCIÓN, el formato de retiro de las guías
          : [`RETIRO EN OFICINA: ${c.agencia}`, c.direccion].filter(Boolean).join(" — ")
        : [c.direccion, c.referencia].filter(Boolean).join(" — "),
      // Agencia: Servientrega; domicilio: la más barata cotizada (solo MCP la respeta).
      ...(carrier ? { carrier } : {}),
      country: config.country,
      state: place.department,
      city: place.city,
      phone: nationalPhone(c.telefono, config.country),
      client_email: c.email ?? "",
      payment_method_id: 1,
      status: config.options.initialStatus,
      type: "FINAL_ORDER",
      rate_type: rateType,
      products,
      calculate_costs_and_shiping: true,
      shop_order_id: order.id,
    });
    forgetDuplicates(client);
    const stage = stageFromDropi(created.status) ?? "por_confirmar";
    await withTenant(db, tenantId, async (tx) => {
      await tx
        .update(orders)
        .set({
          stage,
          dropiOrderId: created.id,
          dropiStatus: created.status,
          uploadedAt: new Date(),
          uploadError: null,
          uploadAttempts: order.uploadAttempts + 1,
          risk,
          ...(shippingCost ? { shippingCost } : {}),
          ...(supplierCost ? { supplierCost } : {}),
          ...(carrier ? { carrier } : {}),
          customer: { ...c, ciudad: place.city, provincia: place.department },
        })
        .where(and(eq(orders.id, orderId), isNull(orders.dropiOrderId)));
      await tx.insert(orderEvents).values({
        orderId,
        source: opts.actor ?? "sistema",
        rawStatus: created.status,
        stage,
        message: `Subido a Dropi: orden #${created.id}${carrier ? ` · ${carrier}${shippingCost ? ` $${shippingCost}` : ""}` : ""}${opts.force ? " (aprobado por un asesor)" : ""}.`,
      });
      // Los datos del pedido en la conversación quedan con la ciudad y provincia de Dropi.
      if (order.conversationId)
        await tx
          .update(conversations)
          .set({
            checkoutState: sql`${conversations.checkoutState} || ${JSON.stringify({
              ciudad: place.city,
              provincia: place.department,
            })}::jsonb`,
          })
          .where(eq(conversations.id, order.conversationId));
    });
    // Aviso al cliente: no bloquea ni hace fallar la subida.
    void deps.onUploaded?.(tenantId, orderId).catch(() => null);
    return { status: "subido", dropiOrderId: created.id };
  } catch (e) {
    if (e instanceof DropiError) return fail(e.message);
    throw e;
  }
}

// ---------- Webhook de estados ----------

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const pick = (o: Json, keys: string[]): unknown => {
  for (const k of keys) {
    const v = k.split(".").reduce<unknown>((a, p) => (isObj(a) ? a[p] : undefined), o);
    if (v != null && v !== "") return v;
  }
  return undefined;
};
const text = (v: unknown) => (v == null || typeof v === "object" ? "" : String(v));

/** Lee un aviso de Dropi (la forma varía): id de la orden, estado, guía y transportadora. */
export function parseDropiWebhook(body: unknown) {
  const o = isObj(body) ? body : {};
  const src = isObj(o.objects) ? o.objects : isObj(o.data) ? o.data : isObj(o.order) ? o.order : o;
  return {
    dropiOrderId: text(pick(src, ["id", "order_id", "orderId", "external_id"])),
    status: text(pick(src, ["status", "estado", "order_status", "new_status"])),
    trackingCode: text(pick(src, ["shipping_guide", "guia", "guide", "tracking_code", "tracking"])),
    carrier: text(
      pick(src, [
        "distribution_company.name",
        "distributionCompany.name",
        "transportadora",
        "carrier",
        "shipping_company",
      ]),
    ),
    guideUrl: guideUrlFrom(src),
  };
}

/** Se llama cuando un pedido cambia de etapa por Dropi (avisos al cliente). */
export type OnStage = (tenantId: string, orderId: string, stage: OrderStage) => Promise<unknown>;

export async function applyDropiWebhook(
  db: Database,
  tenantId: string,
  body: unknown,
  onStage?: OnStage,
) {
  const ev = parseDropiWebhook(body);
  if (!ev.dropiOrderId) return { matched: false as const };
  const r = await applyDropiStatus(db, tenantId, ev, isObj(body) ? body : { body });
  if (r.matched && r.stageChanged) await onStage?.(tenantId, r.orderId, r.stage as OrderStage);
  return r;
}

/** Ventana para pasar a la conversación un pedido rehecho tras cancelar el anterior. */
const RELINK_MS = 7 * 86400_000;

/** Aplica un estado de Dropi (webhook o consulta). Sin cambios no deja evento. */
export async function applyDropiStatus(
  db: Database,
  tenantId: string,
  ev: {
    dropiOrderId: string;
    status: string;
    trackingCode: string;
    carrier: string;
    guideUrl?: string;
  },
  payload?: Record<string, unknown>,
  opts: { onlyChanges?: boolean } = {},
) {
  return withTenant(db, tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.dropiOrderId, ev.dropiOrderId));
    if (!order) return { matched: false as const };
    let stage = nextStage(
      order.stage as OrderStage,
      stageFromDropi(ev.status),
      ev.trackingCode || order.trackingCode || undefined,
    );
    // Traslado a otra agencia pedido a Servientrega: Dropi sigue viendo el paquete en la
    // agencia de origen. Sigue «En tránsito» hasta que el asesor marque que llegó.
    if (stage === "en_oficina" && order.transfer?.status === "solicitado") stage = "en_transito";
    // Novedad con el paquete ya en la agencia (lo mostró el rastreo de Servientrega): sigue
    // «En agencia» con sus recordatorios aunque Dropi vuelva a reportar la novedad.
    if (stage === "novedad" && order.stage === "en_oficina" && order.courier?.agency)
      stage = "en_oficina";
    const changed =
      (ev.status && ev.status !== order.dropiStatus) ||
      (ev.trackingCode && ev.trackingCode !== order.trackingCode) ||
      (ev.carrier && ev.carrier !== order.carrier) ||
      (ev.guideUrl && ev.guideUrl !== order.guideUrl);
    if (opts.onlyChanges && !changed)
      return {
        matched: true as const,
        orderId: order.id,
        stage: order.stage,
        changed: false,
        stageChanged: false,
      };
    await tx
      .update(orders)
      .set({
        ...(ev.status ? { dropiStatus: ev.status } : {}),
        ...(stage ? { stage } : {}),
        ...(ev.trackingCode ? { trackingCode: ev.trackingCode } : {}),
        ...(ev.carrier ? { carrier: ev.carrier } : {}),
        ...(ev.guideUrl ? { guideUrl: ev.guideUrl } : {}),
      })
      .where(eq(orders.id, order.id));
    // El lead sigue al pedido: en agencia, entregado (cerrado), devuelto (perdido).
    if (stage && stage !== order.stage && order.conversationId)
      await syncLeadFromOrder(tx, order.conversationId, stage);
    // Cancelado en Dropi y rehecho con «Nuevo pedido» antes de enterarnos: el pedido nuevo de
    // ese contacto pasa a la conversación (avisos y lead).
    if (
      stage === "cancelado" &&
      order.stage !== "cancelado" &&
      order.conversationId &&
      order.contactId
    ) {
      const pending = await pendingOrderOf(tx, order.contactId, new Date(Date.now() - RELINK_MS));
      if (pending && !(await hasOpenOrder(tx, order.conversationId, order.id)))
        await linkOrder(tx, order.conversationId, pending);
    }
    await tx.insert(orderEvents).values({
      orderId: order.id,
      source: "dropi",
      rawStatus: ev.status || null,
      stage: stage ?? order.stage,
      message: [ev.status, ev.trackingCode && `guía ${ev.trackingCode}`, ev.carrier]
        .filter(Boolean)
        .join(" · "),
      payload: payload ?? null,
    });
    return {
      matched: true as const,
      orderId: order.id,
      stage: stage ?? order.stage,
      changed: true,
      stageChanged: Boolean(stage && stage !== order.stage),
    };
  });
}

/** Pedidos subidos que todavía pueden cambiar de estado. */
const TRACKED: OrderStage[] = [
  "por_confirmar",
  "confirmado",
  "guia_generada",
  "en_transito",
  "en_oficina",
  "novedad",
];

/**
 * Conexión MCP: no hay webhook, así que se consulta el estado de los pedidos vivos.
 * Recorre las tiendas con Dropi conectado (dropi_routes no tiene RLS) y como mucho `perTenant`
 * pedidos por tienda, empezando por los que llevan más tiempo sin actualizarse.
 */
const RELINK_WINDOW_MS = 15 * 86400_000;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Dropi a veces devuelve al crear un número de orden que no es el definitivo (la orden real
 * queda con otro número, creada en el mismo momento). Ese número nunca cambia de estado, así
 * que el pedido se quedaba en «confirmado» y sin avisos. Aquí se busca la orden real por el
 * teléfono del cliente y la fecha de subida, y el pedido pasa a seguir ese número.
 */
export async function relinkDropiOrder(
  deps: DropiDeps,
  tenantId: string,
  client: DropiApi,
  order: {
    id: string;
    dropiOrderId: string;
    uploadedAt: Date | null;
    customer: { telefono?: string };
  },
): Promise<string | null> {
  const at = order.uploadedAt;
  if (!at || Date.now() - at.getTime() > RELINK_WINDOW_MS) return null;
  const digits = (order.customer.telefono ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const tail = digits.slice(-9);
  const found = await client.listOrders(0, 100, {
    from: dayOf(new Date(at.getTime() - 86400_000)),
    until: dayOf(new Date(at.getTime() + 2 * 86400_000)),
  });
  const candidates = found.filter(
    (o) =>
      o.id &&
      o.id !== order.dropiOrderId &&
      o.phone.replace(/\D/g, "").endsWith(tail) &&
      !INACTIVE.test(o.status.toUpperCase()),
  );
  if (!candidates.length) return null;
  return withTenant(deps.db, tenantId, async (tx) => {
    const taken = await tx
      .select({ dropiOrderId: orders.dropiOrderId })
      .from(orders)
      .where(
        inArray(
          orders.dropiOrderId,
          candidates.map((c) => c.id),
        ),
      );
    const used = new Set(taken.map((t) => t.dropiOrderId));
    const free = candidates.filter((c) => !used.has(c.id));
    // La orden real se crea justo después: el número más cercano por encima del guardado.
    const cur = Number(order.dropiOrderId);
    const pick =
      free.filter((c) => Number(c.id) > cur).sort((x, y) => Number(x.id) - Number(y.id))[0] ??
      (free.length === 1 ? free[0] : undefined);
    if (!pick) return null;
    await tx.update(orders).set({ dropiOrderId: pick.id }).where(eq(orders.id, order.id));
    await tx.insert(orderEvents).values({
      orderId: order.id,
      source: "sistema",
      stage: null,
      message: `Dropi dejó la orden con otro número: #${order.dropiOrderId} → #${pick.id}. Desde ahora se sigue la #${pick.id}.`,
      payload: { relink: { from: order.dropiOrderId, to: pick.id } },
    });
    return pick.id;
  });
}

/** Un ítem puede subir varias líneas a Dropi (oferta compuesta): el nombre de cada una. */
function dropiLineNames(items: { name: string; dropiExtras?: { dropiProductId: string }[] }[]) {
  return items.flatMap((i) => [
    i.name,
    ...(i.dropiExtras ?? []).map((e) => `${i.name} (adicional #${e.dropiProductId})`),
  ]);
}

/**
 * Pedidos ya revisados (cuándo): los que Dropi no pudo costear se reintentan pasadas unas
 * horas, sin bloquear a los demás.
 */
const costsTried = new Map<string, { at: number; n: number }>();
const COSTS_RETRY_MS = 6 * 3600_000;
/** Tras estos intentos sin costos el pedido queda «sin costos» y no se consulta más. */
const COSTS_MAX_TRIES = 3;

/**
 * Pedidos subidos antes de guardar los costos: completa el costo de proveedor y el envío
 * (cotizando como al subir) para poder mostrar su ganancia. Pocos por pasada.
 */
export async function fillOrderCosts(
  deps: DropiDeps,
  tenantId: string,
  opts: { limit?: number; pauseMs?: number } = {},
) {
  const { limit = 20, pauseMs = 500 } = opts;
  /** Pausa entre consultas a Dropi: el relleno va de fondo y no compite con la IA. */
  const pause = () => (pauseMs > 0 ? new Promise((r) => setTimeout(r, pauseMs)) : null);
  const dropi = await loadDropi(deps, tenantId).catch(() => null);
  const productInfo = dropi?.client.productInfo?.bind(dropi.client);
  if (!dropi || !productInfo) return 0;
  const { client } = dropi;
  const list = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select()
      .from(orders)
      .where(
        and(
          // También los que aún no se suben: cuentan como vendidos en el Inicio.
          sql`${orders.stage} <> 'cancelado'`,
          sql`(${orders.supplierCost} is null or ${orders.shippingCost} is null)`,
          sql`${orders.createdAt} >= now() - interval '120 days'`,
        ),
      )
      .orderBy(desc(orders.createdAt))
      .limit(1000),
  );
  let filled = 0;
  const now = Date.now();
  const pending = list.filter((x) => {
    // Sin productos de Dropi (inventario propio, servicios) no hay a quién preguntar.
    if (!x.items.some((i) => i.dropiProductId)) return false;
    const t = costsTried.get(x.id);
    return !t || (t.n < COSTS_MAX_TRIES && now - t.at > COSTS_RETRY_MS);
  });
  for (const o of pending.slice(0, limit)) {
    costsTried.set(o.id, { at: now, n: (costsTried.get(o.id)?.n ?? 0) + 1 });
    const products = dropiProducts(o.items);
    if (!products.length) continue;
    let supplierCost = o.supplierCost;
    if (supplierCost == null) {
      const names = dropiLineNames(o.items);
      let cost = 0;
      let known = true;
      for (const [k, p] of products.entries()) {
        await pause();
        const info = await productInfo(p.id, names[k] ?? `#${p.id}`).catch(() => null);
        if (info?.cost == null) known = false;
        else cost += info.cost * p.quantity;
      }
      if (known) supplierCost = cost.toFixed(2);
    }
    let shippingCost = o.shippingCost;
    if (shippingCost == null && client.quote) {
      const c = o.customer;
      const place = await resolvePlace(client, o.rateType, c.ciudad, c.provincia, deps.db).catch(
        () => null,
      );
      if (place?.ok && place.cityId) {
        await pause();
        const q = await client
          .quote({
            cityId: place.cityId,
            zipCode: place.zipCode || null,
            daneCode: place.daneCode || undefined,
            cashOnDelivery: o.rateType === "CON RECAUDO",
            products: products.map((x) => ({
              id: x.id,
              quantity: x.quantity,
              price: x.price,
              variationId: x.variation_id,
            })),
          })
          .catch(() => null);
        // Agencia: Servientrega. A domicilio: la transportadora del pedido o, si Dropi la eligió
        // sin decirla, la más barata que cotiza (la que Dropi suele asignar).
        const want = (c.agencia ? "SERVIENTREGA" : (o.carrier ?? "")).toUpperCase();
        const quoted = (q?.options ?? []).filter((x) => x.cost != null);
        const pick =
          (want ? quoted.find((x) => x.carrier.toUpperCase().includes(want)) : undefined) ??
          (c.agencia ? undefined : quoted.sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0))[0]);
        if (pick?.cost != null) shippingCost = pick.cost.toFixed(2);
      }
    }
    if (supplierCost === o.supplierCost && shippingCost === o.shippingCost) continue;
    await withTenant(deps.db, tenantId, (tx) =>
      tx.update(orders).set({ supplierCost, shippingCost }).where(eq(orders.id, o.id)),
    );
    filled++;
  }
  return filled;
}

export async function syncDropiStatuses(deps: DropiDeps, perTenant = 40, onStage?: OnStage) {
  const tenants = await deps.db.select({ tenantId: dropiRoutes.tenantId }).from(dropiRoutes);
  let updated = 0;
  for (const { tenantId } of tenants) {
    const dropi = await loadDropi(deps, tenantId).catch(() => null);
    const getOrder = dropi?.client.getOrder?.bind(dropi.client);
    if (!getOrder) continue;
    const list = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({
          id: orders.id,
          dropiOrderId: orders.dropiOrderId,
          uploadedAt: orders.uploadedAt,
          customer: orders.customer,
          trackingCode: orders.trackingCode,
          stage: orders.stage,
        })
        .from(orders)
        .where(and(inArray(orders.stage, TRACKED), sql`${orders.dropiOrderId} is not null`))
        .orderBy(orders.updatedAt)
        .limit(perTenant),
    );
    for (const o of list) {
      try {
        let dropiOrderId = o.dropiOrderId as string;
        // Sin guía y aún sin avanzar: puede que Dropi dejara la orden con otro número.
        const fresh = !o.trackingCode && (o.stage === "confirmado" || o.stage === "por_confirmar");
        let st: Awaited<ReturnType<typeof getOrder>> = null;
        let failed = false;
        try {
          st = await getOrder(dropiOrderId);
        } catch (e) {
          if (!(e instanceof DropiError) || e.status === 401 || e.status === 403) throw e;
          failed = true;
        }
        if (dropi && fresh && (failed || !st)) {
          const moved = await relinkDropiOrder(deps, tenantId, dropi.client, {
            ...o,
            dropiOrderId,
          }).catch(() => null);
          if (moved) {
            dropiOrderId = moved;
            st = await getOrder(moved);
          }
        }
        if (!st) continue;
        const r = await applyDropiStatus(
          deps.db,
          tenantId,
          { dropiOrderId, ...st },
          { ...st, via: "consulta" },
          { onlyChanges: true },
        );
        if (r.matched && r.changed) updated++;
        if (r.matched && r.stageChanged)
          await onStage?.(tenantId, r.orderId, r.stage as OrderStage).catch(() => null);
      } catch (e) {
        if (!(e instanceof DropiError)) throw e;
        if (e.status === 401 || e.status === 403) break; // autorización vencida: siguiente tienda
      }
    }
  }
  return { updated };
}
