/**
 * Motor de un turno del agente de ventas, independiente de WhatsApp y de la base:
 * prompt por capas → modelo con herramientas → respuesta + efectos.
 * Lo usan el agente real (sales-agent.ts, efectos en DB/WhatsApp) y el simulador del
 * banco de pruebas (simulate.ts, efectos en memoria).
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import {
  buildBuiltinVariables,
  type CheckoutState,
  chargeText,
  checkoutUpdateSchema,
  chosenDelivery,
  composePrompt,
  contactNetwork,
  describeCheckout,
  enabledDeliveries,
  LOCAL_DELIVERY_LABEL,
  type LocalDeliveryConfig,
  missingCheckoutFields,
  ORDER_STAGES,
  type OrderStage,
  PLATFORM_PROMPT,
  renderTemplate,
} from "@chatea/shared";
import { generateText, type ModelMessage, stepCountIs, tool } from "ai";
import { and, asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { type ResolvedModel, VISION_KINDS } from "../ai/models.js";
import type { DireccionGps } from "../carriers/agencias-geo.js";
import { agencyBlockFromRegistro } from "../carriers/agency-info.js";
import type { Agency, AgencySearch } from "../carriers/servientrega.js";
import { activePrompt, catalogForPrompt, loadProduct } from "../services/catalog.js";
import type { SendInput } from "../whatsapp/service.js";
import { type GpsLocation, mapsLink } from "./format.js";

const { products, productTriggers } = schema;

/** Cómo debe usar el modelo las herramientas (se suma al prompt). */
export const TOOLS_PROMPT = `Herramientas:
- update_order_data: registra cada dato del pedido apenas el cliente lo dé (nombre, teléfono, provincia, ciudad, dirección, cantidad u oferta, variante). En "cantidad" escribe primero el número de unidades de la oferta elegida (p. ej. "2 unidades - oferta $35"), aunque el cliente la nombre por su precio. Llama a la herramienta y luego responde.
- confirm_order: cuando estén todos los datos obligatorios y el cliente haya aceptado el resumen del pedido. Si devuelve "compromiso", sigue esas indicaciones en tu respuesta.
- send_media: envía una imagen, video o audio del producto por su número de recurso cuando ayude a vender (no repitas uno ya enviado).
- change_product: solo si el cliente quiere otro producto de la tienda en lugar del actual (ver «Otros productos de la tienda»).
- handoff_to_human: pasa la conversación a un asesor. Indica el motivo: "cancelacion" si el cliente quiere cancelar o anular su pedido (no lo canceles tú ni insistas más de una vez), "queja" si está molesto o hace un reclamo, "asesor" si pide hablar con una persona, "otro" si pregunta algo que no está en tus instrucciones.
Responde SIEMPRE con texto para el cliente después de usar herramientas. Separa ideas distintas con una línea en blanco: cada párrafo se envía como un mensaje aparte (máximo 3).`;

/**
 * Flujo de venta de inicio a fin (capa de plataforma, vale para todos los productos).
 * El guion del producto da el tono y los argumentos; esto asegura que la venta se cierre
 * con todos los datos y que después de confirmar no se vuelva a vender ni se derive.
 */
export function salesFlowPrompt(agencyOnly: boolean, agencies: boolean, agencyFirst = false) {
  const entrega = agencyOnly
    ? "ciudad y la agencia Servientrega donde retira (con find_agencies y choose_agency; no hay entrega a domicilio)"
    : agencyFirst && agencies
      ? "ciudad y la agencia Servientrega donde retira (con find_agencies y choose_agency); dirección de domicilio solo si el cliente la pide y su ciudad lo permite"
      : agencies
        ? "ciudad y, según prefiera, dirección de entrega con una referencia o la agencia Servientrega donde retira"
        : "ciudad y dirección de entrega con una referencia";
  return `Flujo de la venta (síguelo en orden; la "Etapa" del contexto dice dónde vas):
1. Descubrimiento: saluda, entiende para quién es y qué necesita. Una pregunta a la vez.
2. Oferta: conecta beneficios con su necesidad y ofrece las opciones del catálogo (recomienda una). Resuelve objeciones con lo que dicen tus instrucciones.
3. Datos: cuando quiera comprar, pide solo lo que falte (mira "Faltan para confirmar"), máximo dos datos por mensaje: nombre y apellido, ${entrega}, y la cantidad u oferta. Registra cada dato apenas lo dé.
4. Resumen: con todo registrado, envía un resumen corto: producto, cantidad/oferta, total, nombre, ciudad, ${agencyOnly ? "agencia" : "dirección o agencia"} y pago contra entrega. Pregunta "¿Confirmamos tu pedido?".
5. Confirmación: cuando acepte, llama confirm_order y cierra: pedido registrado, dónde lo recibe copiando TAL CUAL el texto "entrega" que devuelve confirm_order (con sus saltos de línea y emojis; no lo resumas ni lo reescribas), que pagará al recibir y que le enviaremos la guía y le avisaremos cuando llegue. No inventes tiempos de entrega ni transportadoras que no estén en tus instrucciones o en "entrega".
6. Después de confirmar (Etapa confirmado): la venta ya está hecha. No vuelvas a ofrecer ni a pedir datos. Responde sus dudas con el "Estado del pedido" del contexto (agencia, guía, estado). Si quiere cambiar un dato y el pedido aún no está en Dropi, corrígelo con update_order_data; si ya está en Dropi, pásalo a un asesor con handoff_to_human. Si quiere cancelar el pedido, pásalo a un asesor con handoff_to_human (motivo "cancelacion"): tú no cancelas pedidos.
Tú gestionas la entrega y la agencia con tus herramientas: nunca respondas "eso lo ve logística" ni derives algo que puedes resolver con los datos que tienes.`;
}

/** Inventario propio: datos que usa el bot (formas de entrega, ficha del local y stock). */
export interface LocalTurn {
  delivery: LocalDeliveryConfig;
  /** Ficha del local con emojis (storeBlock). */
  ficha: string;
  currency: string;
  /** Unidades disponibles del producto de la conversación (null = no se controla). */
  stock: number | null;
}

/**
 * Flujo de venta de una tienda con inventario propio: mismos pasos de venta, pero la entrega
 * es retiro en el local, envío a domicilio o a una agencia Servientrega (las que active la
 * tienda), y el pedido se aparta en vez de subirse a Dropi.
 */
export function localSalesFlowPrompt(l: LocalTurn, agencies: boolean) {
  const opts = enabledDeliveries(l.delivery).filter((k) => k !== "agencia" || agencies);
  const cargo = chargeText(l.delivery, l.currency);
  const formas = opts
    .map((k) =>
      k === "local"
        ? `   · local (${LOCAL_DELIVERY_LABEL.local}): no pidas ciudad ni dirección. Al confirmar le das la ficha del local${l.delivery.horasApartado ? ` y le dices que se lo guardamos ${l.delivery.horasApartado} horas` : ""}.`
        : k === "domicilio"
          ? `   · domicilio (${LOCAL_DELIVERY_LABEL.domicilio}): pide ciudad y dirección con una referencia (o que comparta su ubicación de WhatsApp). Avísale: "${cargo}"`
          : `   · agencia (${LOCAL_DELIVERY_LABEL.agencia}): busca con él la agencia Servientrega más cercana (pasos abajo). Avísale: "${cargo}"`,
    )
    .join("\n");
  const pregunta =
    opts.length > 1
      ? `Pregúntale cómo prefiere recibirlo (${opts.map((k) => LOCAL_DELIVERY_LABEL[k].toLowerCase()).join(", o ")}) y registra su elección con update_order_data en "entrega" (${opts.join(" | ")}).`
      : `La única forma de entrega es ${LOCAL_DELIVERY_LABEL[opts[0] ?? "local"].toLowerCase()}: no preguntes otra.`;
  return `Flujo de la venta (síguelo en orden; la "Etapa" del contexto dice dónde vas). La tienda vende su propio inventario (no es envío contra entrega por transportadora):
1. Descubrimiento: saluda, entiende para quién es y qué necesita. Una pregunta a la vez.
2. Oferta: conecta beneficios con su necesidad y ofrece las opciones del catálogo (recomienda una). Resuelve objeciones con lo que dicen tus instrucciones.
3. Datos: cuando quiera comprar, pide solo lo que falte (mira "Faltan para confirmar"), máximo dos datos por mensaje: nombre y apellido, la cantidad u oferta y la forma de entrega. Registra cada dato apenas lo dé. ${pregunta}
${formas}
4. Stock: mira "Stock disponible" en el contexto. Si no alcanza para lo que pide, no confirmes: dile cuántas unidades quedan (o que está agotado) y ofrécele lo que hay.
5. Resumen: con todo registrado, envía un resumen corto: producto, cantidad/oferta, total, nombre y la forma de entrega (local, dirección o agencia). Pregunta "¿Confirmamos tu pedido?".
6. Confirmación: cuando acepte, llama confirm_order y cierra copiando TAL CUAL el texto "entrega" que devuelve confirm_order (con sus saltos de línea y emojis; no lo resumas ni lo reescribas). El pago se hace al retirar en el local o como lo coordine un asesor; no prometas pago contra entrega por transportadora ni tiempos que no estén en tus instrucciones.
7. Después de confirmar (Etapa confirmado): la venta ya está hecha. No vuelvas a ofrecer ni a pedir datos. Responde sus dudas con el "Estado del pedido" del contexto. Si quiere cambiar un dato, corrígelo con update_order_data; si ya se envió o se entregó, pásalo a un asesor con handoff_to_human. Si quiere cancelar el pedido, pásalo a un asesor con handoff_to_human (motivo "cancelacion"): tú no cancelas pedidos.
${l.ficha ? `Ficha del local (cuando pregunte dónde queda, el horario o el teléfono, cópiala TAL CUAL con sus saltos de línea):\n${l.ficha}` : ""}`;
}

/** Inventario propio: dónde recibe el pedido, listo para copiar en la confirmación. */
export function localDeliveryText(s: CheckoutState, l: LocalTurn): string {
  const entrega = chosenDelivery(s, l.delivery);
  const cargo = `🚚 ${chargeText(l.delivery, l.currency)}`;
  if (entrega === "agencia") {
    const ficha = agencyBlockFromRegistro(s.agencia);
    return [`Te lo enviamos a la agencia Servientrega 👇`, ficha, cargo].filter(Boolean).join("\n");
  }
  if (entrega === "domicilio") {
    const referencia = (s.referencia ?? "").replace(/\s*·?\s*Ubicación GPS: \S+/g, "").trim();
    const dir = [s.direccion, referencia, s.ciudad].map((x) => x?.trim()).filter(Boolean);
    return [`🏠 Te lo enviamos a: ${dir.join(", ")}`, cargo].join("\n");
  }
  const horas = l.delivery.horasApartado;
  return [`Te lo guardamos${horas ? ` por ${horas} horas` : ""}. Lo retiras en 👇`, l.ficha]
    .filter(Boolean)
    .join("\n");
}

export const CONFIRMED_LABEL = "pedido_confirmado";

/** Tiempo máximo de un turno del modelo (incluye herramientas). */
export const TURN_TIMEOUT_MS = 90_000;

export interface AgentPrompt {
  text: string;
  media: { kind: string; url: string; caption: string }[];
}

/** Primera línea útil de la descripción (beneficio en pocas palabras). */
function shortDescription(text: string) {
  const line = text
    .split(/\n|(?<=[.!?])\s/)
    .map((l) => l.replace(/[*_#>`]/g, "").trim())
    .find((l) => l.length > 8);
  return line ? (line.length > 110 ? `${line.slice(0, 107)}…` : line) : "";
}

/**
 * Cliente que escribe sin palabra clave ni anuncio: la IA pregunta qué le interesa, muestra los
 * productos disponibles (y el sitio web de la tienda) y al elegir sigue el flujo de ese producto.
 */
export function noProductPrompt(
  tenantName: string,
  catalog: { id: string; name: string; description: string; price: string; currency: string }[],
  keywords: { productId: string; value: string }[],
  websiteUrl: string | null,
) {
  const list = catalog
    .map((p) => {
      const kw = keywords.filter((k) => k.productId === p.id).map((k) => k.value);
      const desc = shortDescription(p.description);
      return `- id=${p.id} | ${p.name}${desc ? ` — ${desc}` : ""} | ${p.price} ${p.currency}${kw.length ? ` | palabras: ${kw.join(", ")}` : ""}`;
    })
    .join("\n");
  return `## Cliente sin producto elegido (${tenantName})
El cliente escribió sin decir qué producto busca (no usó una palabra clave ni vino de un anuncio).
1. Saluda con calidez en un mensaje corto y pregúntale con qué producto le podemos ayudar o qué necesita resolver.
2. Muéstrale los productos disponibles en una lista breve: un renglón por producto con su nombre y para qué sirve (sin precios ni ids, salvo que pregunte el precio).${websiteUrl ? `\n3. Invítalo a ver todo el catálogo en ${websiteUrl}.` : ""}
- Si menciona un síntoma o necesidad, recomienda el producto que mejor encaje y explica por qué en una frase.
- Apenas quede claro cuál producto le interesa, llama a select_product con su id y continúa con el flujo de venta de ese producto. No pidas datos de entrega antes de elegir producto.
- Si ya escribió algo que coincide con un producto (nombre o palabra clave), llama a select_product sin volver a preguntar.
- No inventes productos fuera de esta lista. Si no tenemos lo que busca, dilo con amabilidad y ofrece lo más cercano.

Productos disponibles:
${list || "(catálogo vacío)"}`;
}

/**
 * Con producto ya elegido: los demás productos de la tienda, por si el cliente pide otro
 * (vino por un anuncio pero quiere algo distinto, o cambia de opinión antes de confirmar).
 */
export function otherProductsPrompt(
  catalog: { id: string; name: string; description: string; price: string; currency: string }[],
) {
  if (!catalog.length) return "";
  const list = catalog
    .map((p) => {
      const desc = shortDescription(p.description);
      return `- id=${p.id} | ${p.name}${desc ? ` — ${desc}` : ""} | ${p.price} ${p.currency}`;
    })
    .join("\n");
  return `## Otros productos de la tienda
Tu guion es del producto de arriba. Si el cliente dice claramente que quiere otro producto de esta lista en lugar de ese (no solo una pregunta de paso), llama a change_product con su id y sigue la venta con el nuevo. Si solo pregunta por otro, respóndele en una frase y vuelve al producto actual. No cambies de producto después de confirmar el pedido.
${list}`;
}

/** Prompt del producto (o de catálogo general si aún no hay producto). null = producto no existe. */
export async function loadAgentPrompt(
  tx: Tx,
  opts: { productId: string | null; tenantName: string; country: string },
): Promise<AgentPrompt | null> {
  const common = await activePrompt(tx, "common", null);
  if (!opts.productId) {
    const [catalog, keywords, [settings], master] = await Promise.all([
      tx
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
          price: products.price,
          currency: products.currency,
        })
        .from(products)
        .where(eq(products.status, "activo"))
        .orderBy(asc(products.name))
        .limit(50),
      tx
        .select({ productId: productTriggers.productId, value: productTriggers.value })
        .from(productTriggers)
        .where(eq(productTriggers.kind, "keyword")),
      tx.select({ websiteUrl: schema.tenantSettings.websiteUrl }).from(schema.tenantSettings),
      activePrompt(tx, "master", null),
    ]);
    return {
      text: [
        PLATFORM_PROMPT,
        common?.content ?? "",
        master?.content ?? "",
        noProductPrompt(opts.tenantName, catalog, keywords, settings?.websiteUrl ?? null),
      ]
        .filter((t) => t.trim())
        .join("\n\n---\n\n"),
      media: [],
    };
  }
  const product = await loadProduct(tx, opts.productId);
  if (!product) return null;
  const [master, productPrompt, others] = await Promise.all([
    activePrompt(tx, "master", null),
    activePrompt(tx, "product", product.id),
    tx
      .select({
        id: products.id,
        name: products.name,
        description: products.description,
        price: products.price,
        currency: products.currency,
      })
      .from(products)
      .where(and(eq(products.status, "activo"), ne(products.id, product.id)))
      .orderBy(asc(products.name))
      .limit(50),
  ]);
  const composed = composePrompt({
    platform: PLATFORM_PROMPT,
    common: common?.content,
    master: master?.content,
    product: {
      mode: (productPrompt?.mode ?? "libre") as "libre" | "guiado",
      content: productPrompt?.content ?? "",
      sections: productPrompt?.sections ?? {},
      variables: productPrompt?.variables ?? {},
    },
    builtins: buildBuiltinVariables(
      catalogForPrompt(product, { name: opts.tenantName, country: opts.country }),
    ),
  });
  // Recargos por entrega a domicilio: el sistema los suma al pedido; la IA debe decirlos.
  const fees = product.offers.filter((o) => Number(o.homeDeliveryFee ?? 0) > 0);
  const feeText = fees.length
    ? `\n\n---\n\nRECARGO POR ENTREGA A DOMICILIO (lo suma el sistema al pedido; inclúyelo en el resumen y en el total que le confirmas al cliente; si retira en agencia no hay recargo):\n${fees
        .map(
          (o) =>
            `- ${o.quantity} x $${o.totalPrice}: a domicilio +$${Number(o.homeDeliveryFee).toFixed(2)} = $${(Number(o.totalPrice) + Number(o.homeDeliveryFee)).toFixed(2)}`,
        )
        .join("\n")}`
    : "";
  const othersText = others.length ? `\n\n---\n\n${otherProductsPrompt(others)}` : "";
  // Variables sin valor: el modelo tiende a copiarlas tal cual ("Hola, soy {{nombre_asesor}}").
  const missingText = composed.missing.length
    ? `\n\n---\n\nDATOS SIN CONFIGURAR: ${composed.missing.map((m) => `{{${m}}}`).join(", ")} no tienen valor. Nunca escribas llaves ni nombres de variables al cliente: omite ese dato con naturalidad (si falta tu nombre o rol, preséntate solo como asesor de ${opts.tenantName}).`
    : "";
  return { text: composed.text + feeText + othersText + missingText, media: product.media };
}

/**
 * Textos fijos del embudo (mensaje inicial, pregunta de entrada) con las {{variables}} del
 * prompt del producto ya reemplazadas; las que no tengan valor se quitan.
 */
export async function renderFunnelText(
  tx: Tx,
  product: NonNullable<Awaited<ReturnType<typeof loadProduct>>>,
  tenant: { name: string; country: string },
  texts: string[],
): Promise<string[]> {
  if (!texts.some((t) => t.includes("{{"))) return texts.map((t) => t.trim());
  const productPrompt = await activePrompt(tx, "product", product.id);
  const vars = {
    ...(productPrompt?.variables ?? {}),
    ...buildBuiltinVariables(catalogForPrompt(product, tenant)),
  };
  return texts.map((t) => stripPlaceholders(renderTemplate(t, vars).text));
}

/** Nombre, país y zona horaria de la tienda. */
export async function tenantInfo(db: Database, tenantId: string) {
  const [org] = await db
    .select({ name: schema.organization.name })
    .from(schema.organization)
    .where(eq(schema.organization.id, tenantId));
  const settings = await withTenant(db, tenantId, async (tx) => {
    const [s] = await tx.select().from(schema.tenantSettings);
    return s;
  });
  return {
    name: org?.name ?? "",
    country: settings?.country ?? "",
    timezone: settings?.timezone ?? "America/Guayaquil",
  };
}

/** Por qué la IA pasa la conversación a un humano (define el aviso por Telegram). */
export const HANDOFF_MOTIVOS = ["cancelacion", "queja", "asesor", "otro"] as const;
export type HandoffMotivo = (typeof HANDOFF_MOTIVOS)[number];

/** Efectos de las herramientas: DB/WhatsApp en el agente real, memoria en el simulador. */
export interface TurnIO {
  saveCheckout(state: CheckoutState, label?: string): Promise<void>;
  handoff(reason: string, motivo?: HandoffMotivo): Promise<void>;
  selectProduct(productId: string): Promise<boolean>;
  /** Valida la ciudad contra la cobertura de Dropi (solo si la tienda conectó Dropi). */
  checkCity?(
    ciudad: string,
    provincia?: string,
  ): Promise<
    | { ok: true; city: string; department: string }
    | { ok: false; reason: string; options?: string[] }
  >;
  /** Agencias de Servientrega cerca de lo que dijo el cliente (si la tienda lo activó). */
  findAgencies?(texto: string, hint?: { ciudad?: string }): Promise<AgencySearch>;
  /** Valida la agencia elegida (registro o nombre de una agencia mostrada). */
  chooseAgency?(value: string): Promise<Agency | null>;
  /** Agencias con retiro más cercanas a un punto GPS. */
  agenciesNear?(lat: number, lon: number): Promise<AgencySearch>;
  /** Dirección aproximada de un punto GPS (calle, barrio, ciudad). */
  reverseGeocode?(lat: number, lon: number): Promise<DireccionGps | null>;
  /**
   * El cliente dice que ya retiró su pedido en la agencia (Servientrega no lo registró):
   * detiene los recordatorios y avisa al dueño. withPhoto = acaba de mandar el comprobante.
   */
  reportPickup?(withPhoto: boolean): Promise<{ ok: boolean; reason?: string }>;
  /**
   * Al confirmar: si la huella del cliente muestra pocas entregas (menos del % de la tienda),
   * lo registra en el pedido y devuelve su % de entregas; si no, null.
   */
  lowDelivery?(): Promise<{ entregas: number } | null>;
  /** Inventario propio: ¿alcanza el stock para lo que pide? (unidades según la oferta). */
  checkStock?(state: CheckoutState): Promise<{ ok: boolean; pide: number; disponible: number }>;
}

/** Tiempo máximo para la dirección aproximada de una ubicación GPS. */
const REVERSE_BUDGET_MS = 12_000;

const LOCATION_PROMPT = (domicilio: boolean, agencia: boolean) =>
  `- use_location: el cliente compartió su ubicación GPS ([ubicación GPS del cliente] en el chat). Úsala en vez de pedirle que escriba la dirección:${
    agencia
      ? `
  · para="agencia": te da las agencias Servientrega con retiro más cercanas a ese punto, con su distancia. Ofrécele la primera como la más cercana (su "ficha" tal cual y a cuántos km) y las otras como opción (nombre y dirección); cuando elija, llama choose_agency con su "registro".`
      : ""
  }${
    domicilio
      ? `
  · para="domicilio": guarda el punto en el pedido (el mensajero lo recibe como enlace de mapa) y te da la dirección aproximada con la calle transversal más cercana. Confírmasela al cliente y pídele lo que falte para encontrarlo: número de casa o departamento y una referencia (color de la casa, un local cercano). Regístralo con update_order_data.`
      : ""
  }${
    domicilio && agencia
      ? `
  · Si no sabes si prefiere entrega a domicilio o retirar en agencia, pregúntaselo antes de usarla.`
      : ""
  }`;

type AgencyLite = Agency & { distanciaKm?: number };
/** Lo que ve el modelo de una búsqueda de agencias. */
const agenciesForModel = (r: AgencySearch) => ({
  ok: r.agencias.length > 0 || r.estado === "falta_sector",
  estado: r.estado,
  ciudad: r.ciudad,
  agenciasConRetiroEnLaCiudad: r.totalCiudad,
  nota: r.nota || undefined,
  agencias: (r.agencias as AgencyLite[]).map((a) => ({
    registro: a.registro,
    nombre: a.nombreCorto,
    direccion: a.direccion,
    sector: a.sector,
    horario: a.horario,
    sabados: a.finDeSemana,
    ficha: agencyBlockFromRegistro(a.registro),
    ...(typeof a.distanciaKm === "number" ? { distanciaKm: a.distanciaKm } : {}),
  })),
});

/** Dónde recibe el pedido, listo para copiar en la confirmación (ficha de agencia o domicilio). */
export function deliveryText(s: CheckoutState): string {
  const ficha = agencyBlockFromRegistro(s.agencia);
  if (ficha) return `Lo retiras en 👇\n${ficha}`;
  const referencia = (s.referencia ?? "").replace(/\s*·?\s*Ubicación GPS: \S+/g, "").trim();
  const dir = [s.direccion, referencia, s.ciudad].map((x) => x?.trim()).filter(Boolean);
  return dir.length ? `🏠 Te lo entregamos en: ${dir.join(", ")}` : "";
}

/** Referencia del pedido con el enlace del mapa (reemplaza uno anterior). */
function withMapLink(referencia: string | undefined, link: string) {
  const base = (referencia ?? "").replace(/\s*·?\s*Ubicación GPS: \S+/g, "").trim();
  const tag = `Ubicación GPS: ${link}`;
  return base ? `${base.slice(0, 300 - tag.length - 3)} · ${tag}` : tag;
}

const normCity = (v?: string) =>
  (v ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

const AGENCY_STEPS = `  · find_agencies con la ciudad y el sector, barrio o una referencia tal como lo dijo el cliente (si lo corrige, usa lo más reciente). Según "estado": unica → confírmale esa agencia; cercanas → ofrécele la primera como la más cercana y las otras como opción; lista → muéstralas numeradas (nombre corto y dirección) y pídele que responda con el número; falta_sector → pídele el sector o barrio, o una referencia (parque, colegio, avenida, centro comercial), y vuelve a buscar; sin_retiro o sin_ciudad → explícale con amabilidad y pide otra zona o ciudad.
  · Si el cliente nombra una zona o agencia ("Huachi Grande", "la del centro"), relaciónala con las mostradas; si no está, búscala con find_agencies.
  · Cuando elija, llama choose_agency con el "registro" exacto de esa agencia: eso deja agencia, ciudad y provincia en el pedido. Nunca escribas la agencia a mano con update_order_data ni inventes agencias; solo se ofrecen las que devuelve la herramienta (todas entregan en oficina).
  · Cada agencia trae su "ficha" (nombre, dirección, horarios, teléfono y mapa, ya con emojis). Cuando des la información de UNA agencia (la única o más cercana, la que eligió, o si pregunta por su dirección, horario, teléfono o ubicación), copia su "ficha" TAL CUAL, con sus saltos de línea; no la resumas ni cambies datos. En listas numeradas de varias agencias usa solo nombre y dirección.
  · Al confirmar el pedido, la agencia donde retira va en el texto "entrega" de confirm_order, y le avisaremos cuando el paquete llegue.`;

const AGENCY_PROMPT_OPCION = `- Retiro en agencia Servientrega (opcional): cuando el cliente dé su ciudad, ofrécele retirar el pedido en una agencia Servientrega cercana como alternativa a la entrega a domicilio. Si prefiere la agencia:
${AGENCY_STEPS}`;

const AGENCY_PROMPT_SOLO = `- ENTREGA EN AGENCIA SERVIENTREGA (regla de la tienda, tiene prioridad sobre el guion): todos los pedidos se envían a una agencia Servientrega donde el cliente retira y paga; NO hay entrega a domicilio, así que no pidas dirección de domicilio. Los datos de entrega son: nombre y apellido, ciudad y la agencia elegida. Pide ciudad y sector o barrio donde le quede mejor retirarlo:
${AGENCY_STEPS}`;

const AGENCY_PROMPT_PRIMERO = (
  homeCities: string[],
) => `- ENTREGA: AGENCIA SERVIENTREGA PRIMERO (regla de la tienda, tiene prioridad sobre el guion): la opción principal es retirar y pagar en una agencia Servientrega. Pide ciudad y sector o barrio y ofrécele la agencia más cercana; no ofrezcas entrega a domicilio por tu cuenta.
${AGENCY_STEPS}
  · Entrega a domicilio: solo si el cliente la pide${
    homeCities.length
      ? ` y su ciudad es una de estas: ${homeCities.join(", ")}. Entonces pídele dirección con una referencia y regístrala con update_order_data. Si la pide en otra ciudad, explícale con amabilidad que ahí solo hay retiro en agencia y ofrécele la más cercana.`
      : `: hoy la tienda no entrega a domicilio en ninguna ciudad, así que explícale con amabilidad que solo hay retiro en agencia y ofrécele la más cercana.`
  }`;

const CITY_PROMPT = `- check_city: apenas el cliente diga su ciudad, verifícala (con su provincia si la dio). Si hay varias con ese nombre, pregúntale la provincia; si no hay cobertura, díselo con amabilidad y pide otra ciudad o una dirección cercana.`;

/** Pedido esperando en la agencia: el cliente puede decir que ya lo retiró. */
export const PICKUP_PROMPT = `El pedido está en la agencia esperando que el cliente lo retire:
- report_pickup: si el cliente dice que YA retiró el paquete ("ya lo retiré", "ya me lo dieron", "ya fui a la agencia y me lo entregaron"), llámala con conComprobante=false. Luego agradécele y pídele una foto de la guía o del comprobante de retiro, explicándole que es para que Servientrega lo registre (así no le siguen llegando recordatorios). Si dice que lo retirará después, NO la uses.
- Cuando el cliente envíe esa foto (una imagen de la guía, el paquete con la guía o el comprobante) después de decir que retiró, llama report_pickup con conComprobante=true y agradécele. No vuelvas a pedirla si ya la mandó.`;

/**
 * Posventa con modelo que ve imágenes: el cliente manda la foto de un producto que recibió (el
 * regalo de la oferta suele ser uno al azar) y pregunta cómo se usa.
 */
export const RECEIVED_PRODUCT_PROMPT = `Si el cliente envía la foto de un producto que recibió (por ejemplo el regalo de la oferta) y pregunta qué es o cómo se toma o se usa:
- Identifícalo por lo que se lee en la etiqueta (nombre, marca, presentación). Si es un producto de tu catálogo o del que tienes información en tus instrucciones, usa esa información.
- Si no lo conoces, explícale SOLO lo que está impreso en el envase (modo de uso, dosis, advertencias), con tus palabras pero sin agregar nada. Nunca inventes dosis, horarios ni beneficios.
- Si en la foto no se leen las indicaciones, pídele con amabilidad una foto más cercana de la parte de atrás o del costado del envase, donde suelen estar.
- Si está embarazada, en lactancia, toma medicamentos o tiene alguna enfermedad, recomiéndale consultar a su médico antes de usarlo.`;

/** Tiempo máximo para consultar la huella al confirmar (la respuesta no espera más). */
const HUELLA_BUDGET_MS = 8_000;

const retiro = (agencia: boolean) =>
  agencia ? "retirar el pedido en la agencia" : "recibir el pedido";

/** Lo que devuelve confirm_order cuando el cliente tiene historial de devoluciones. */
export const COMMITMENT_PROMPT = (agencia: boolean) =>
  `IMPORTANTE: este cliente tiene devoluciones en pedidos anteriores (otras tiendas incluidas). Después de copiar el texto "entrega", en un mensaje aparte y con calidez, pídele su compromiso de ${retiro(agencia)}:
- Cuéntale con tacto que en el sistema de envíos aparecen algunas devoluciones en sus pedidos anteriores. No lo acuses, no lo regañes y no menciones porcentajes, "huella" ni "riesgo".
- Explícale por qué importa: cada devolución genera costos de envío y de regreso para la tienda, y con más devoluciones las transportadoras pueden dejar de aceptarle pedidos con pago contra entrega.
- Recuérdale lo que gana al ${retiro(agencia)} (su producto y sus beneficios) y que ya está separado para él.
- Pídele que esté pendiente del celular para la llamada de la transportadora y que tenga listo el pago.
- Termina con una pregunta directa: si se compromete a ${retiro(agencia)}.`;

/** En los turnos siguientes, mientras el pedido no se entrega. */
export const COMMITMENT_FOLLOWUP = (agencia: boolean) =>
  `Compromiso de entrega: este cliente tiene devoluciones en pedidos anteriores y ya se le pidió comprometerse a ${retiro(agencia)} (el objetivo es que esta venta no termine en devolución).
- Si se compromete, agradécele y refuerza: que esté atento al celular y tenga listo el pago.
- Si duda, pone excusas o pregunta por qué, responde con empatía, resuelve su duda y vuelve a pedir el compromiso con amabilidad; sé persuasivo, recordándole el valor del producto, sin presionar de forma agresiva.
- Si ya no lo quiere, intenta retenerlo una vez; si insiste, pasa a un asesor con handoff_to_human (motivo cancelacion).
- No menciones porcentajes, "huella" ni "riesgo".`;

/** Etapas en las que el pedido todavía puede terminar en devolución. */
const COMMITMENT_STAGES = new Set([
  "pendiente_subida",
  "revision",
  "error_subida",
  "por_confirmar",
  "confirmado",
  "guia_generada",
  "en_transito",
  "en_oficina",
  "novedad",
]);

/**
 * Lo que dice el rastreo de Servientrega del pedido (novedad), para que la IA explique el motivo
 * real en vez de suponer. Vacío si no hay nada.
 */
function courierNote(c: NonNullable<TurnInput["order"]>["courier"]) {
  if (!c) return "";
  const day = (iso: string) => iso.slice(0, 10);
  return [
    c.novedad
      ? `\nMotivo de la novedad según el rastreo de Servientrega (${day(c.novedad.at)}): ${c.novedad.text}. Explícaselo al cliente con tus palabras y ayúdalo a resolverlo.`
      : "",
    c.agency
      ? `\nEl rastreo muestra que el paquete ya está en la agencia ${c.agency.name} (desde ${day(c.agency.at)}): puede retirarlo con su número de guía y cédula.`
      : "",
    c.review
      ? `\nServientrega registró «${c.review.text}» sin más detalle: no inventes el motivo; si el cliente pregunta, dile que lo estamos revisando con la agencia.`
      : "",
  ].join("");
}

export interface TurnInput {
  resolved: ResolvedModel;
  /** Pedido de la conversación (para responder en la posventa). */
  order?: {
    stage: string;
    dropiOrderId: string | null;
    trackingCode: string | null;
    carrier: string | null;
    total: string;
    currency: string;
    /** Se le pidió compromiso de entrega (huella con devoluciones). */
    compromiso?: boolean;
    /** Rastreo de Servientrega: motivo de la novedad, marca sin detalle y agencia. */
    courier?: {
      novedad?: { text: string; at: string } | null;
      review?: { text: string; at: string } | null;
      agency?: { name: string; at: string } | null;
    } | null;
  } | null;
  /** La tienda solo envía a agencia: la agencia reemplaza a la dirección (obligatoria). */
  agencyOnly?: boolean;
  /** Agencia primero: domicilio solo si el cliente lo pide y su ciudad está en la lista. */
  agencyFirst?: { homeCities: string[] } | null;
  /** Última ubicación GPS que compartió el cliente (activa use_location). */
  location?: GpsLocation | null;
  /** Inventario propio (null = dropshipping con Dropi, el flujo de siempre). */
  local?: LocalTurn | null;
  prompt: AgentPrompt;
  /** ¿La conversación ya tiene producto? (si no, se ofrece select_product) */
  hasProduct: boolean;
  checkout: CheckoutState;
  context: { now: Date; timezone: string; customerName: string; phone: string };
  messages: ModelMessage[];
  io: TurnIO;
}

export interface TurnResult {
  reply: string;
  outbox: SendInput[];
  calls: { name: string; input: unknown }[];
  state: CheckoutState;
  handedOff: boolean;
  usage: { input: number; output: number; cached: number; steps: number };
}

export async function runAgentTurn(t: TurnInput): Promise<TurnResult> {
  const now = new Intl.DateTimeFormat("es", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: t.context.timezone,
  }).format(t.context.now);
  const media = t.prompt.media;
  const mediaList = media
    .map((m, i) => `${i + 1}. [${m.kind}] ${m.caption || "(sin descripción)"}`)
    .join("\n");
  // Caché de prompt: la parte fija (instrucciones + catálogo + recursos) va primero y es
  // idéntica en cada turno, así el proveedor la reutiliza (Anthropic con cacheControl;
  // OpenAI, xAI y Gemini cachean prefijos automáticamente). Lo que cambia va después.
  const local = t.local ?? null;
  // Inventario propio: sin cobertura de Dropi; agencias solo si la tienda envía a agencia.
  const checkCity = local ? undefined : t.io.checkCity?.bind(t.io);
  const findAgencies = local && !local.delivery.agencia ? undefined : t.io.findAgencies?.bind(t.io);
  const chooseAgency = findAgencies ? t.io.chooseAgency?.bind(t.io) : undefined;
  // Messenger / Instagram: Meta no da el teléfono, así que es un dato obligatorio más.
  const network = contactNetwork(t.context.phone);
  const needsPhone = network !== "whatsapp";
  const rules = local
    ? {
        local: {
          local: local.delivery.local,
          domicilio: local.delivery.domicilio,
          agencia: local.delivery.agencia && Boolean(findAgencies),
        },
        needsPhone,
      }
    : { agencyOnly: Boolean(t.agencyOnly && findAgencies), needsPhone };
  const loc = t.location ?? null;
  const agenciesNear = findAgencies ? t.io.agenciesNear?.bind(t.io) : undefined;
  const first = findAgencies && !local && !rules.agencyOnly ? (t.agencyFirst ?? null) : null;
  /** Modo «agencia primero»: ¿se acepta domicilio en esa ciudad? */
  const homeOk = (ciudad?: string) => {
    if (!first) return true;
    const c = normCity(ciudad);
    return Boolean(c) && first.homeCities.some((h) => normCity(h) === c);
  };
  const homeDenied = (ciudad?: string) =>
    `En ${ciudad || "esa ciudad"} la tienda no entrega a domicilio: solo retiro en agencia Servientrega. Explícaselo con amabilidad y ofrécele la agencia más cercana.`;
  const locDomicilio = Boolean(
    loc &&
      (local ? local.delivery.domicilio : !rules.agencyOnly && (!first || first.homeCities.length)),
  );
  const locAgencia = Boolean(loc && agenciesNear && chooseAgency);
  const agencyPrompt =
    findAgencies &&
    (local
      ? `- Envío a agencia Servientrega:\n${AGENCY_STEPS}`
      : rules.agencyOnly
        ? AGENCY_PROMPT_SOLO
        : first
          ? AGENCY_PROMPT_PRIMERO(first.homeCities)
          : AGENCY_PROMPT_OPCION);
  const stableSystem = [
    t.prompt.text,
    [
      TOOLS_PROMPT,
      local
        ? localSalesFlowPrompt(local, Boolean(findAgencies))
        : salesFlowPrompt(Boolean(rules.agencyOnly), Boolean(findAgencies), Boolean(first)),
      checkCity && CITY_PROMPT,
      agencyPrompt,
    ]
      .filter(Boolean)
      .join("\n"),
    mediaList ? `Recursos disponibles para send_media:\n${mediaList}` : "",
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");
  const pickupOn = t.order?.stage === "en_oficina" && Boolean(t.io.reportPickup);
  // El paquete ya pudo llegar a sus manos y el modelo ve las fotos que manda.
  const receivedOn =
    (t.order?.stage === "en_oficina" || t.order?.stage === "entregado") &&
    Boolean(t.resolved.kind && VISION_KINDS.includes(t.resolved.kind));
  const dynamicSystem = `Contexto de esta conversación (datos del sistema, no del cliente):
- Fecha y hora local: ${now}
- Nombre de WhatsApp del cliente: ${t.context.customerName}
${
  needsPhone
    ? `- Canal: ${network === "instagram" ? "Instagram" : "Facebook Messenger"}. No tenemos su teléfono: pídeselo (celular para la entrega) junto con los demás datos y regístralo en "telefono".`
    : `- Teléfono del cliente: ${t.context.phone}`
}
${describeCheckout(t.checkout, rules)}${
  local && local.stock !== null
    ? `\nStock disponible del producto: ${local.stock > 0 ? `${local.stock} unidades` : "AGOTADO"}`
    : ""
}${
  t.order
    ? `\nEstado del pedido: ${ORDER_STAGES[t.order.stage as OrderStage] ?? t.order.stage}${t.order.dropiOrderId ? ` · Dropi #${t.order.dropiOrderId}` : ""}${t.order.trackingCode ? ` · guía ${t.order.trackingCode}` : ""}${t.order.carrier ? ` · ${t.order.carrier}` : ""} · total ${t.order.total} ${t.order.currency}${courierNote(t.order.courier)}`
    : ""
}${pickupOn ? `\n${PICKUP_PROMPT}` : ""}${receivedOn ? `\n${RECEIVED_PRODUCT_PROMPT}` : ""}${
  t.order?.compromiso && COMMITMENT_STAGES.has(t.order.stage)
    ? `\n${COMMITMENT_FOLLOWUP(t.order.stage === "en_oficina" || Boolean(t.checkout.agencia?.trim()))}`
    : ""
}${
  locDomicilio || locAgencia
    ? `\n\nUbicación del cliente:\n${LOCATION_PROMPT(locDomicilio, locAgencia)}${
        first
          ? '\n  · Agencia primero: usa para="agencia" salvo que el cliente haya pedido entrega a domicilio.'
          : ""
      }`
    : ""
}`;

  const outbox: SendInput[] = [];
  const calls: { name: string; input: unknown }[] = [];
  let state: CheckoutState = { ...t.checkout };
  let handedOff = false;
  /** Cambió de producto en este turno: el guion y los recursos cargados son del anterior. */
  let switched = false;

  const tools = {
    update_order_data: tool({
      description: "Registra o corrige datos del pedido que el cliente acaba de dar.",
      // «entrega» (local | domicilio | agencia) solo existe con inventario propio.
      inputSchema: (local
        ? checkoutUpdateSchema.omit({ etapa: true })
        : checkoutUpdateSchema.omit({ etapa: true, entrega: true })) as ReturnType<
        typeof checkoutUpdateSchema.omit<{ etapa: true }>
      >,
      execute: async (input) => {
        calls.push({ name: "update_order_data", input });
        const clean: Partial<CheckoutState> = Object.fromEntries(
          Object.entries(input).filter(([, v]) => typeof v === "string" && v.trim()),
        );
        // Agencia primero: la dirección de domicilio solo vale en las ciudades permitidas.
        const ciudad = clean.ciudad ?? state.ciudad;
        let motivo: string | undefined;
        if (first && clean.direccion && !state.agencia?.trim() && ciudad && !homeOk(ciudad)) {
          delete clean.direccion;
          delete clean.referencia;
          motivo = homeDenied(ciudad);
        }
        state = {
          ...state,
          ...clean,
          etapa: state.etapa === "confirmado" ? "confirmado" : "datos",
        };
        await t.io.saveCheckout(state);
        return motivo
          ? { ok: false, motivo, faltan: missingCheckoutFields(state, rules) }
          : { ok: true, faltan: missingCheckoutFields(state, rules) };
      },
    }),
    confirm_order: tool({
      description: "Marca el pedido como confirmado por el cliente.",
      inputSchema: z.object({}),
      execute: async () => {
        calls.push({ name: "confirm_order", input: {} });
        const faltan = missingCheckoutFields(state, rules);
        if (faltan.length) return { ok: false, faltan };
        if (first && !state.agencia?.trim() && !homeOk(state.ciudad))
          return { ok: false, motivo: homeDenied(state.ciudad), faltan: ["agencia"] };
        if (local && t.io.checkStock) {
          const st = await t.io.checkStock(state).catch(() => null);
          if (st && !st.ok)
            return {
              ok: false,
              motivo:
                st.disponible > 0
                  ? `Solo quedan ${st.disponible} unidades y pidió ${st.pide}. Díselo y ofrécele lo disponible.`
                  : "El producto está agotado. Díselo con amabilidad; no confirmes el pedido.",
            };
        }
        if (local) {
          const entrega = chosenDelivery(state, rules.local ?? local.delivery);
          if (entrega) state = { ...state, entrega };
        }
        state = { ...state, etapa: "confirmado" };
        await t.io.saveCheckout(state, CONFIRMED_LABEL);
        const entrega = local ? localDeliveryText(state, local) : deliveryText(state);
        // Huella con devoluciones: pedir compromiso de recibirlo (sin demorar la respuesta).
        const low = t.io.lowDelivery
          ? await Promise.race([
              t.io.lowDelivery().catch(() => null),
              new Promise<null>((r) => setTimeout(() => r(null), HUELLA_BUDGET_MS)),
            ])
          : null;
        return low
          ? { ok: true, entrega, compromiso: COMMITMENT_PROMPT(Boolean(state.agencia?.trim())) }
          : { ok: true, entrega };
      },
    }),
    handoff_to_human: tool({
      description: "Pasa la conversación a un asesor humano y pausa la IA.",
      inputSchema: z.object({
        reason: z.string().max(300),
        motivo: z.enum(HANDOFF_MOTIVOS).optional(),
      }),
      execute: async ({ reason, motivo }) => {
        calls.push({ name: "handoff_to_human", input: { reason, motivo } });
        handedOff = true;
        await t.io.handoff(reason, motivo ?? "otro");
        return { ok: true };
      },
    }),
    ...(pickupOn && t.io.reportPickup
      ? {
          report_pickup: tool({
            description:
              "El cliente dice que ya retiró su pedido en la agencia (o envía la foto del comprobante de retiro).",
            inputSchema: z.object({
              conComprobante: z
                .boolean()
                .describe("true si en este mensaje envió la foto de la guía o del comprobante"),
            }),
            execute: async ({ conComprobante }) => {
              calls.push({ name: "report_pickup", input: { conComprobante } });
              return (
                (await t.io.reportPickup?.(conComprobante)) ?? {
                  ok: false,
                  reason: "No disponible",
                }
              );
            },
          }),
        }
      : {}),
    ...(media.length
      ? {
          send_media: tool({
            description: "Envía un recurso del producto (imagen, video o audio) por su número.",
            inputSchema: z.object({ resource: z.number().int().min(1) }),
            execute: async ({ resource }) => {
              calls.push({ name: "send_media", input: { resource } });
              if (switched)
                return {
                  ok: false,
                  error:
                    "cambiaste_de_producto: los recursos del nuevo estarán en el próximo turno",
                };
              const m = media[resource - 1];
              if (!m || !["image", "video", "audio", "document"].includes(m.kind))
                return { ok: false, error: "recurso_no_existe" };
              outbox.push({
                kind: "media",
                mediaType: m.kind as "image" | "video" | "audio" | "document",
                url: m.url,
                caption: m.caption || undefined,
              });
              return { ok: true };
            },
          }),
        }
      : {}),
    ...(checkCity
      ? {
          check_city: tool({
            description:
              "Verifica si hay envío a la ciudad del cliente y la registra en el pedido.",
            inputSchema: z.object({
              ciudad: z.string().min(2).max(80),
              provincia: z.string().max(80).optional(),
            }),
            execute: async ({ ciudad, provincia }) => {
              calls.push({ name: "check_city", input: { ciudad, provincia } });
              try {
                const r = await checkCity(ciudad, provincia);
                if (!r.ok) return { ok: false, motivo: r.reason, opciones: r.options };
                state = {
                  ...state,
                  ciudad: r.city,
                  provincia: r.department,
                  etapa: state.etapa === "confirmado" ? "confirmado" : "datos",
                };
                await t.io.saveCheckout(state);
                return { ok: true, ciudad: r.city, provincia: r.department };
              } catch {
                // Dropi no responde: no se bloquea la venta, se valida al subir.
                return { ok: true, nota: "No se pudo verificar ahora; continúa con la venta." };
              }
            },
          }),
        }
      : {}),
    ...(findAgencies
      ? {
          find_agencies: tool({
            description:
              "Busca las agencias Servientrega con retiro en oficina para la ciudad y el sector, barrio o referencia del cliente.",
            inputSchema: z.object({
              texto: z
                .string()
                .min(2)
                .max(200)
                .describe("Ciudad y sector, barrio, calles o referencia, como lo dijo el cliente"),
            }),
            execute: async ({ texto }) => {
              calls.push({ name: "find_agencies", input: { texto } });
              try {
                const r = await findAgencies(texto, { ciudad: state.ciudad });
                return agenciesForModel(r);
              } catch {
                return { ok: false, motivo: "No se pudo consultar las agencias ahora." };
              }
            },
          }),
          ...(chooseAgency
            ? {
                choose_agency: tool({
                  description:
                    "Registra la agencia Servientrega que eligió el cliente (el registro que devolvió find_agencies).",
                  inputSchema: z.object({ registro: z.string().min(3).max(300) }),
                  execute: async ({ registro }) => {
                    calls.push({ name: "choose_agency", input: { registro } });
                    const a = await chooseAgency(registro).catch(() => null);
                    if (!a)
                      return {
                        ok: false,
                        motivo: "Esa agencia no está en la búsqueda: vuelve a usar find_agencies.",
                      };
                    if (!a.entregaEnOficina)
                      return { ok: false, motivo: "Esa agencia no entrega paquetes al cliente." };
                    let ciudad = a.ciudad;
                    let provincia = a.provincia;
                    let aviso: string | undefined;
                    // El destino en Dropi es la ciudad de la agencia: se valida su cobertura.
                    if (checkCity) {
                      const c = await checkCity(a.ciudad, a.provincia).catch(() => null);
                      if (c?.ok) {
                        ciudad = c.city;
                        provincia = c.department;
                      } else if (c && !c.ok) aviso = c.reason;
                    }
                    state = {
                      ...state,
                      agencia: a.registro,
                      ...(local ? { entrega: "agencia" as const } : {}),
                      ciudad,
                      provincia,
                      etapa: state.etapa === "confirmado" ? "confirmado" : "datos",
                    };
                    await t.io.saveCheckout(state);
                    return {
                      ok: true,
                      agencia: a.nombreCorto,
                      direccion: a.direccion,
                      horario: a.horario,
                      sabados: a.finDeSemana,
                      ficha: agencyBlockFromRegistro(a.registro),
                      ciudad,
                      provincia,
                      aviso,
                      faltan: missingCheckoutFields(state, rules),
                    };
                  },
                }),
              }
            : {}),
        }
      : {}),
    ...(loc && (locDomicilio || locAgencia)
      ? {
          use_location: tool({
            description:
              "Usa la ubicación GPS que compartió el cliente: agencias Servientrega más cercanas (para retiro) o guardar el punto y la dirección aproximada (para entrega a domicilio).",
            inputSchema: z.object({
              para: z
                .enum(
                  locDomicilio && locAgencia
                    ? ["domicilio", "agencia"]
                    : locAgencia
                      ? ["agencia"]
                      : ["domicilio"],
                )
                .describe("domicilio = entrega en ese punto; agencia = retiro en la más cercana"),
            }),
            execute: async ({ para }) => {
              calls.push({ name: "use_location", input: { para } });
              if (para === "agencia") {
                if (!agenciesNear) return { ok: false, motivo: "No hay retiro en agencia." };
                try {
                  return agenciesForModel(await agenciesNear(loc.lat, loc.lon));
                } catch {
                  return { ok: false, motivo: "No se pudo consultar las agencias ahora." };
                }
              }
              const geo = t.io.reverseGeocode
                ? await Promise.race([
                    t.io.reverseGeocode(loc.lat, loc.lon).catch(() => null),
                    new Promise<null>((r) =>
                      setTimeout(() => r(null), REVERSE_BUDGET_MS).unref?.(),
                    ),
                  ])
                : null;
              let ciudad = state.ciudad;
              let provincia = state.provincia;
              let aviso: string | undefined;
              if (!ciudad?.trim() && geo?.ciudad) {
                ciudad = geo.ciudad;
                provincia = geo.provincia || provincia;
                if (checkCity) {
                  const c = await checkCity(geo.ciudad, geo.provincia || undefined).catch(
                    () => null,
                  );
                  if (c?.ok) {
                    ciudad = c.city;
                    provincia = c.department;
                  } else if (c && !c.ok) {
                    ciudad = state.ciudad;
                    provincia = state.provincia;
                    aviso = c.reason;
                  }
                }
              }
              if (!homeOk(ciudad)) return { ok: false, motivo: homeDenied(ciudad) };
              const aproximada = loc.place || geo?.direccion || "";
              // Ya escribió su dirección: se le suma la transversal del mapa como referencia.
              const escrita = state.direccion?.trim();
              const cruce = geo?.transversal;
              const direccion = escrita
                ? cruce && !normCity(escrita).includes(normCity(cruce))
                  ? `${escrita} y ${cruce}`.slice(0, 300)
                  : escrita
                : aproximada || undefined;
              state = {
                ...state,
                ciudad,
                provincia,
                direccion,
                ...(local ? { entrega: "domicilio" as const } : {}),
                referencia: withMapLink(state.referencia, mapsLink(loc)),
                etapa: state.etapa === "confirmado" ? "confirmado" : "datos",
              };
              await t.io.saveCheckout(state);
              return {
                ok: true,
                guardado: "El punto del mapa quedó en la referencia del pedido.",
                direccionAproximada: aproximada || "(sin nombre de calle en el mapa)",
                calleTransversal: geo?.transversal || undefined,
                barrio: geo?.barrio || undefined,
                ciudad: ciudad || undefined,
                provincia: provincia || undefined,
                aviso,
                faltan: missingCheckoutFields(state, rules),
              };
            },
          }),
        }
      : {}),
    ...(!t.hasProduct
      ? {
          select_product: tool({
            description: "Fija el producto que le interesa al cliente (id del catálogo).",
            inputSchema: z.object({ productId: z.uuid() }),
            execute: async ({ productId }) => {
              calls.push({ name: "select_product", input: { productId } });
              const ok = await t.io.selectProduct(productId);
              return ok ? { ok: true } : { ok: false, error: "producto_no_existe" };
            },
          }),
        }
      : {
          change_product: tool({
            description:
              "Cambia el producto de la conversación por otro de la lista «Otros productos de la tienda» cuando el cliente quiere ese en lugar del actual.",
            inputSchema: z.object({ productId: z.uuid() }),
            execute: async ({ productId }) => {
              calls.push({ name: "change_product", input: { productId } });
              if (state.etapa === "confirmado")
                return {
                  ok: false,
                  motivo:
                    "El pedido ya está confirmado: no se cambia el producto. Si el cliente quiere otro, pásalo a un asesor con handoff_to_human.",
                };
              const ok = await t.io.selectProduct(productId);
              if (!ok) return { ok: false, error: "producto_no_existe" };
              switched = true;
              // La cantidad/oferta y la variante eran del producto anterior; nombre, ciudad,
              // dirección y agencia siguen sirviendo.
              const { cantidad: _c, variante: _v, ...rest } = state;
              state = rest;
              await t.io.saveCheckout(state);
              return {
                ok: true,
                nota: "Producto cambiado. Confírmale el cambio con su nombre y precio de la lista y pregúntale qué necesita saber; en tu próximo mensaje tendrás el guion, las ofertas y los recursos del nuevo producto. Vuelve a pedir la cantidad u oferta.",
                faltan: missingCheckoutFields(state, rules),
              };
            },
          }),
        }),
  };

  const result = await generateText({
    // Sin límite, un proveedor colgado deja la conversación bloqueada (no responde nunca).
    abortSignal: AbortSignal.timeout(TURN_TIMEOUT_MS),
    model: t.resolved.model,
    temperature: t.resolved.temperature,
    instructions: [
      {
        role: "system",
        content: stableSystem,
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      },
      { role: "system", content: dynamicSystem },
    ],
    messages: t.messages,
    tools,
    stopWhen: stepCountIs(5),
    maxOutputTokens: 800,
  });
  return {
    reply: stripPlaceholders(result.text),
    outbox,
    calls,
    state,
    handedOff,
    usage: {
      input: result.totalUsage.inputTokens ?? 0,
      output: result.totalUsage.outputTokens ?? 0,
      cached: result.totalUsage.inputTokenDetails?.cacheReadTokens ?? 0,
      steps: result.steps.length,
    },
  };
}

/**
 * Última red: quita {{variables}} que el modelo haya copiado del prompt y ordena la puntuación
 * que queda ("Hola, soy {{a}}, {{b}}. Vi…" → "Hola. Vi…").
 */
export function stripPlaceholders(text: string): string {
  if (!text.includes("{{")) return text.trim();
  return text
    .replace(/\b(soy|me llamo|mi nombre es)\s+(\{\{[^}]*\}\}[\s,y]*)+/gi, "")
    .replace(/[ \t]*,?[ \t]*\{\{[^}]*\}\}/g, "")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/,\s*,/g, ",")
    .replace(/[ \t]+([.,!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
