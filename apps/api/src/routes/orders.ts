import { randomBytes } from "node:crypto";
import { type Database, schema, withTenant } from "@chatea/db";
import {
  DROPI_COUNTRIES,
  type DropiCountry,
  decryptSecret,
  dropiOptionsSchema,
  encryptSecret,
  LOCAL_DELIVERIES,
  LOCAL_STAGES,
  maskSecret,
  NOTICE_TEMPLATE_PARAMS,
  NOTICE_VARIABLES,
  nationalPhone,
  ORDER_STAGE_KEYS,
  type OrderStage,
  OWN_STOCK_STAGES,
} from "@chatea/shared";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { ciudadDe, deCiudad, type Geocoder } from "../carriers/agencias-geo.js";
import {
  AGENCY_MODES,
  type Agency,
  type AgencyMode,
  agenciesByReference,
  agencyMode,
  agencySettings,
  setAgencyMode,
} from "../carriers/servientrega.js";
import { DropiClient, DropiError } from "../dropi/client.js";
import { authorizeUrl, exchangeCode, pkce, registerClient } from "../dropi/mcp.js";
import { linkOrderToConversation } from "../orders/link.js";
import { noticeVars } from "../orders/notify.js";
import {
  applyDropiWebhook,
  buyerHistory,
  countryOf,
  createManualOrder,
  createOrderFromConversation,
  type DropiConfig,
  type DropiDeps,
  dropiClient,
  forgetDropiClient,
  listPlaces,
  loadDropi,
  type OnStage,
  OrderError,
  quoteManual,
  readDropiConfig,
  updateManualOrder,
  uploadOrder,
  writeDropiConfig,
} from "../orders/service.js";
import { createWebOrder, webOrderSchema } from "../orders/web.js";
import { requireTenant } from "../plugins/tenant.js";
import { advanceLead } from "../services/leads.js";
import { expireHolds, loadStore, releaseForOrder } from "../services/store.js";
import { storeName } from "../telegram/sales.js";

const {
  integrations,
  dropiRoutes,
  webOrderRoutes,
  orders,
  orderEvents,
  contacts,
  conversations,
  auditLog,
  tenantSettings,
} = schema;
const isUuid = (v: string) => z.uuid().safeParse(v).success;
const countryEnum = z.enum(Object.keys(DROPI_COUNTRIES) as [DropiCountry, ...DropiCountry[]]);
/** Vigencia del enlace de autorización de Dropi. */
const OAUTH_TTL = 15 * 60_000;
/** Pedidos por consulta: el tablero trae los más recientes; la Lista, los del rango de fechas. */
const ORDERS_LIMIT = 500;
const ORDERS_RANGE_LIMIT = 1000;
/** Para buscar sin tildes en la base (mismo largo en ambas). */
const ACCENTS = "áéíóúüñàèìòùâêîôûäëïö";
const PLAIN = "aeiouunaeiouaeiouaeio";
const isDay = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

const dropiBody = z.object({
  /** Vacío = mantener el token guardado. */
  token: z.string().trim().max(4000).optional(),
  country: countryEnum,
  options: dropiOptionsSchema,
});

const oauthStart = z.object({ country: countryEnum, options: dropiOptionsSchema });

const customerPatch = z
  .object({
    nombre: z.string().trim().max(120),
    apellido: z.string().trim().max(120),
    telefono: z.string().trim().max(30),
    provincia: z.string().trim().max(80),
    ciudad: z.string().trim().max(80),
    direccion: z.string().trim().max(300),
    referencia: z.string().trim().max(300),
    email: z.string().trim().max(120),
  })
  .partial();

const orderPatch = z.object({
  customer: customerPatch.optional(),
  notes: z.string().max(1000).optional(),
  rateType: z.enum(["CON RECAUDO", "SIN RECAUDO"]).optional(),
  cancel: z.boolean().optional(),
  /** Costos escritos a mano (cuando Dropi no los da): null los borra. */
  supplierCost: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,2})?$/)
    .nullable()
    .optional(),
  shippingCost: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,2})?$/)
    .nullable()
    .optional(),
});

const manualOrderBase = z.object({
  customer: z.object({
    nombre: z.string().trim().min(1, "Falta el nombre").max(120),
    apellido: z.string().trim().min(1, "Falta el apellido").max(120),
    telefono: z.string().trim().min(7, "Falta el teléfono").max(30),
    provincia: z.string().trim().max(80).default(""),
    ciudad: z.string().trim().max(80).default(""),
    direccion: z.string().trim().max(300).default(""),
    referencia: z.string().trim().max(300).default(""),
    email: z.string().trim().max(120).optional(),
    /** Retiro en agencia Servientrega: NOMBRE---SECTOR---DIRECCIÓN (la dirección es la de la agencia). */
    agencia: z.string().trim().max(400).optional(),
  }),
  /** Inventario propio: retiro en el local, envío a domicilio o a agencia (sin Dropi). */
  entrega: z.enum(LOCAL_DELIVERIES).optional(),
  items: z
    .array(
      z.object({
        productId: z.uuid(),
        quantity: z.number().int().min(1).max(99),
        variant: z.string().trim().max(120).optional(),
      }),
    )
    .min(1, "Agrega al menos un producto")
    .max(10),
  total: z.number().positive().max(100_000).optional(),
  rateType: z.enum(["CON RECAUDO", "SIN RECAUDO"]).default("CON RECAUDO"),
  notes: z.string().trim().max(1000).default(""),
  /** Subirlo a Dropi apenas se guarda. */
  upload: z.boolean().default(false),
  /** Pedido armado desde la ficha de una conversación. */
  conversationId: z.uuid().optional(),
  /** Transportadora elegida para domicilio (vacío = la más barata al subir). */
  carrier: z.string().trim().max(60).nullable().optional(),
});
/** Ciudad y dirección son obligatorias salvo que el cliente retire en el local. */
const needsAddress = (
  o: { entrega?: string; customer: { ciudad: string; direccion: string } },
  ctx: z.RefinementCtx,
) => {
  if (o.entrega === "local") return;
  if (o.customer.ciudad.length < 2)
    ctx.addIssue({ code: "custom", path: ["customer", "ciudad"], message: "Falta la ciudad" });
  if (o.customer.direccion.length < 3)
    ctx.addIssue({
      code: "custom",
      path: ["customer", "direccion"],
      message: "Falta la dirección",
    });
};
const manualOrder = manualOrderBase.superRefine(needsAddress);

export async function orderRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    dropi: Omit<DropiDeps, "db">;
    publicBaseUrl: string;
    /** URL del buscador de agencias Servientrega (vacía = no disponible). */
    agencyUrl?: string;
    /** Ubica en el mapa las calles o la referencia del pedido manual (null = sin mapa). */
    geocoder?: Geocoder | null;
    /** Avisos al cliente cuando Dropi cambia la etapa. */
    onStage?: OnStage;
    /** Entró un pedido de la tienda web (para refrescar la bandeja). */
    onWebOrder?: (tenantId: string, conversationId: string | null) => void;
  },
) {
  const { auth, db } = opts;
  const deps: DropiDeps = { db, ...opts.dropi };
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);

  // ---------- Integración Dropi ----------

  const webhookUrl = async (tenantId: string) => {
    const [r] = await db.select().from(dropiRoutes).where(eq(dropiRoutes.tenantId, tenantId));
    return r ? `${opts.publicBaseUrl}/api/webhooks/dropi/${r.secret}` : null;
  };

  /** Transportadoras de la cuenta Dropi (solo MCP), para elegir cuáles no usar. */
  app.get("/api/integrations/dropi/carriers", { preHandler: admins }, async (req, reply) => {
    const dropi = await loadDropi(deps, req.ctx.tenantId).catch(() => null);
    if (!dropi?.client.listCarriers) return { available: false, carriers: [] };
    try {
      const list = await dropi.client.listCarriers();
      return { available: true, carriers: [...new Set(list.map((c) => c.name))].sort() };
    } catch (e) {
      return reply
        .code(502)
        .send({ error: "dropi_no_responde", message: (e as Error).message.slice(0, 200) });
    }
  });

  app.get("/api/integrations/dropi", { preHandler: admins }, async (req) => {
    const [row] = await withTenant(db, req.ctx.tenantId, (tx) =>
      tx.select().from(integrations).where(eq(integrations.kind, "dropi")),
    );
    if (!row) return { connected: false, options: dropiOptionsSchema.parse({}) };
    const cfg = readDropiConfig(row.configEnc, deps.encryptionKey);
    return {
      connected: row.status === "active",
      mode: cfg.mode,
      authError: cfg.mode === "mcp" ? (cfg.authError ?? null) : null,
      country: cfg.country,
      options: cfg.options,
      tokenHint: cfg.mode === "token" ? maskSecret(cfg.token) : undefined,
      webhookUrl: await webhookUrl(req.ctx.tenantId),
      updatedAt: row.updatedAt,
    };
  });

  app.put("/api/integrations/dropi", { preHandler: admins }, async (req, reply) => {
    const parsed = dropiBody.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: parsed.error.issues });
    const { tenantId, userId } = req.ctx;
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx.select().from(integrations).where(eq(integrations.kind, "dropi")),
    );
    const prev = row ? readDropiConfig(row.configEnc, deps.encryptionKey) : null;
    const newToken = parsed.data.token || "";
    // Conectado por cuenta Dropi (MCP) y sin token nuevo: solo cambian las opciones.
    const keepMcp = prev?.mode === "mcp" && !newToken && prev.mcp;
    const token = newToken || (prev?.mode === "token" ? prev.token : "");
    if (!keepMcp && !token)
      return reply.code(400).send({ error: "falta_token", message: "Pega el token de Dropi." });

    // Se valida contra Dropi si cambia el token o el país.
    if (!keepMcp && (!prev || token !== prev.token || parsed.data.country !== prev.country)) {
      try {
        const provinces = await new DropiClient(
          token,
          parsed.data.country,
          deps.fetchImpl,
        ).departments();
        if (!provinces.length)
          throw new DropiError("Dropi respondió sin provincias para ese país.");
      } catch (e) {
        if (e instanceof DropiError)
          return reply.code(422).send({ error: "dropi_rechazo", message: e.message });
        throw e;
      }
    }

    const cfg: DropiConfig = keepMcp
      ? { ...prev, country: parsed.data.country, options: parsed.data.options }
      : { mode: "token", token, country: parsed.data.country, options: parsed.data.options };
    const configEnc = writeDropiConfig(cfg, deps.encryptionKey);
    await withTenant(db, tenantId, async (tx) => {
      if (row)
        await tx
          .update(integrations)
          .set({ configEnc, status: "active" })
          .where(eq(integrations.id, row.id));
      else await tx.insert(integrations).values({ kind: "dropi", configEnc, status: "active" });
      await tx.insert(auditLog).values({ actorUserId: userId, action: "dropi.guardar" });
    });
    await db
      .insert(dropiRoutes)
      .values({ tenantId, secret: randomBytes(24).toString("base64url") })
      .onConflictDoNothing();
    return { ok: true, webhookUrl: await webhookUrl(tenantId) };
  });

  // ---------- Conectar con la cuenta de Dropi (MCP + OAuth) ----------

  const redirectUri = `${opts.publicBaseUrl}/api/integrations/dropi/oauth/callback`;
  const backToPanel = (q: Record<string, string>) =>
    `${opts.publicBaseUrl}/panel/integraciones/dropi?${new URLSearchParams(q)}`;

  app.post("/api/integrations/dropi/oauth/start", { preHandler: admins }, async (req, reply) => {
    const b = oauthStart.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "datos_invalidos" });
    try {
      const clientId = await registerClient(redirectUri, deps.fetchImpl);
      const { verifier, challenge } = pkce();
      // El estado va cifrado: lleva el verificador PKCE y a quién pertenece la autorización.
      const state = encryptSecret(
        JSON.stringify({
          t: req.ctx.tenantId,
          u: req.ctx.userId,
          v: verifier,
          c: clientId,
          country: b.data.country,
          options: b.data.options,
          exp: Date.now() + OAUTH_TTL,
        }),
        deps.encryptionKey,
      );
      return { url: authorizeUrl({ clientId, redirectUri, state, challenge }) };
    } catch (e) {
      if (e instanceof DropiError)
        return reply.code(502).send({ error: "dropi_rechazo", message: e.message });
      throw e;
    }
  });

  // Dropi vuelve aquí tras iniciar sesión. Se exige la misma sesión que inició la conexión,
  // así nadie puede colgar su cuenta de Dropi en otra tienda (ni al revés).
  app.get<{ Querystring: Record<string, string | undefined> }>(
    "/api/integrations/dropi/oauth/callback",
    { preHandler: admins },
    async (req, reply) => {
      const q = req.query;
      if (q.error)
        return reply.redirect(
          backToPanel({ dropi_error: q.error_description || "Dropi no autorizó la conexión." }),
        );
      let st: {
        t: string;
        u: string;
        v: string;
        c: string;
        country: DropiCountry;
        options: unknown;
        exp: number;
      };
      try {
        st = JSON.parse(decryptSecret(q.state ?? "", deps.encryptionKey));
      } catch {
        return reply.redirect(backToPanel({ dropi_error: "Enlace de autorización inválido." }));
      }
      const { tenantId, userId } = req.ctx;
      if (st.exp < Date.now() || !q.code)
        return reply.redirect(
          backToPanel({ dropi_error: "La autorización venció; inténtalo de nuevo." }),
        );
      if (st.t !== tenantId || st.u !== userId)
        return reply.redirect(
          backToPanel({ dropi_error: "La autorización era para otra tienda o usuario." }),
        );
      try {
        const mcp = await exchangeCode(
          { code: q.code, verifier: st.v, redirectUri, clientId: st.c },
          deps.fetchImpl,
        );
        const cfg: DropiConfig = {
          mode: "mcp",
          token: "",
          mcp,
          country: countryEnum.parse(st.country),
          options: dropiOptionsSchema.parse(st.options ?? {}),
        };
        forgetDropiClient(tenantId); // la sesión anterior (revocada) no se reutiliza
        // Prueba real: la cuenta responde (y deja los tokens renovados si hiciera falta).
        const provinces = await dropiClient(deps, tenantId, cfg).departments();
        if (!provinces.length) throw new DropiError("Dropi respondió sin provincias.");
        const configEnc = writeDropiConfig(cfg, deps.encryptionKey);
        await withTenant(db, tenantId, async (tx) => {
          const [row] = await tx
            .select({ id: integrations.id })
            .from(integrations)
            .where(eq(integrations.kind, "dropi"));
          if (row)
            await tx
              .update(integrations)
              .set({ configEnc, status: "active" })
              .where(eq(integrations.id, row.id));
          else await tx.insert(integrations).values({ kind: "dropi", configEnc, status: "active" });
          await tx
            .insert(auditLog)
            .values({ actorUserId: userId, action: "dropi.conectar_cuenta" });
        });
        await db
          .insert(dropiRoutes)
          .values({ tenantId, secret: randomBytes(24).toString("base64url") })
          .onConflictDoNothing();
        return reply.redirect(backToPanel({ dropi: "conectado" }));
      } catch (e) {
        if (e instanceof DropiError) return reply.redirect(backToPanel({ dropi_error: e.message }));
        throw e;
      }
    },
  );

  app.delete("/api/integrations/dropi", { preHandler: admins }, async (req) => {
    await withTenant(db, req.ctx.tenantId, async (tx) => {
      await tx.delete(integrations).where(eq(integrations.kind, "dropi"));
      await tx
        .insert(auditLog)
        .values({ actorUserId: req.ctx.userId, action: "dropi.desconectar" });
    });
    await db.delete(dropiRoutes).where(eq(dropiRoutes.tenantId, req.ctx.tenantId));
    return { ok: true };
  });

  // ---------- Buscador de agencias Servientrega ----------

  app.get("/api/integrations/servientrega", { preHandler: admins }, async (req) => {
    const { mode, homeCities } = await agencySettings(db, req.ctx.tenantId, deps.encryptionKey);
    return { available: Boolean(opts.agencyUrl), mode, homeCities, enabled: mode !== "off" };
  });

  app.put("/api/integrations/servientrega", { preHandler: admins }, async (req, reply) => {
    const b = z
      .object({
        mode: z.enum(AGENCY_MODES as [AgencyMode, ...AgencyMode[]]).optional(),
        /** Forma anterior: true = «opcion». */
        enabled: z.boolean().optional(),
        /** Modo «primero»: ciudades con entrega a domicilio. */
        homeCities: z.array(z.string().trim().min(2).max(80)).max(50).optional(),
      })
      .safeParse(req.body);
    if (!b.success || (!b.data.mode && b.data.enabled === undefined))
      return reply.code(400).send({ error: "datos_invalidos" });
    const mode: AgencyMode = b.data.mode ?? (b.data.enabled ? "opcion" : "off");
    if (mode !== "off" && !opts.agencyUrl)
      return reply.code(409).send({ error: "no_disponible", message: "Falta SERVIENTREGA_URL." });
    const prev = await agencySettings(db, req.ctx.tenantId, deps.encryptionKey);
    const homeCities = [...new Set(b.data.homeCities ?? prev.homeCities)];
    await setAgencyMode(db, req.ctx.tenantId, mode, deps.encryptionKey, homeCities);
    await withTenant(db, req.ctx.tenantId, (tx) =>
      tx.insert(auditLog).values({ actorUserId: req.ctx.userId, action: `agencias.${mode}` }),
    );
    return { ok: true, mode, homeCities, enabled: mode !== "off" };
  });

  // ---------- Webhook de Dropi (público; la URL lleva un secreto por tienda) ----------

  app.post<{ Params: { secret: string } }>("/api/webhooks/dropi/:secret", async (req, reply) => {
    const secret = req.params.secret;
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(secret)) return reply.code(404).send();
    const [route] = await db.select().from(dropiRoutes).where(eq(dropiRoutes.secret, secret));
    if (!route) return reply.code(404).send();
    const r = await applyDropiWebhook(db, route.tenantId, req.body, opts.onStage);
    if (!r.matched)
      req.log.info({ tenantId: route.tenantId }, "webhook de Dropi sin pedido conocido");
    // 200 siempre: si no es un pedido nuestro, que Dropi reintente no sirve de nada.
    return { ok: true };
  });

  // ---------- Pedidos de la tienda web (público; la URL lleva un secreto por tienda) ----------

  const webOrdersUrl = (secret: string) =>
    `${opts.publicBaseUrl}/api/webhooks/web-orders/${secret}`;

  app.get("/api/integrations/web-orders", { preHandler: admins }, async (req) => {
    const [r] = await db
      .select()
      .from(webOrderRoutes)
      .where(eq(webOrderRoutes.tenantId, req.ctx.tenantId));
    return { url: r ? webOrdersUrl(r.secret) : null };
  });

  /** Crea la URL (o la cambia: la anterior deja de funcionar). */
  app.post("/api/integrations/web-orders", { preHandler: admins }, async (req) => {
    const secret = randomBytes(24).toString("base64url");
    await db
      .insert(webOrderRoutes)
      .values({ tenantId: req.ctx.tenantId, secret })
      .onConflictDoUpdate({ target: webOrderRoutes.tenantId, set: { secret } });
    await withTenant(db, req.ctx.tenantId, (tx) =>
      tx.insert(auditLog).values({ actorUserId: req.ctx.userId, action: "tienda_web.url" }),
    );
    return { url: webOrdersUrl(secret) };
  });

  app.post<{ Params: { secret: string } }>(
    "/api/webhooks/web-orders/:secret",
    async (req, reply) => {
      const secret = req.params.secret;
      if (!/^[A-Za-z0-9_-]{20,64}$/.test(secret)) return reply.code(404).send();
      const [route] = await db
        .select()
        .from(webOrderRoutes)
        .where(eq(webOrderRoutes.secret, secret));
      if (!route) return reply.code(404).send();
      const body = webOrderSchema.safeParse(req.body);
      if (!body.success)
        return reply.code(400).send({ error: "datos_invalidos", detail: body.error.issues });
      const tenantId = route.tenantId;
      try {
        const { order, created } = await createWebOrder(db, tenantId, body.data);
        if (created) {
          opts.onWebOrder?.(tenantId, order.conversationId);
          // Igual que un pedido cerrado por la IA: se sube solo si la tienda lo tiene activo.
          const dropi = await loadDropi(deps, tenantId).catch(() => null);
          if (dropi?.config.options.autoUpload)
            void uploadOrder(deps, tenantId, order.id, { actor: "sistema" }).catch((err) =>
              req.log.error({ orderId: order.id, err }, "falló la subida del pedido web"),
            );
        }
        return { ok: true, id: order.id, repetido: !created };
      } catch (err) {
        if (err instanceof OrderError) return reply.code(422).send({ error: err.message });
        throw err;
      }
    },
  );

  // ---------- Pedidos ----------

  const selectOrder = {
    id: orders.id,
    stage: orders.stage,
    // Desde cuándo está en la etapa actual según Dropi (p. ej. días en la agencia sin retirar).
    stageSince: sql<
      string | null
    >`(select max(e.created_at) from order_events e where e.order_id = ${orders.id} and e.stage = ${orders.stage} and e.source = 'dropi')`,
    source: orders.source,
    customer: orders.customer,
    items: orders.items,
    total: orders.total,
    currency: orders.currency,
    shippingCost: orders.shippingCost,
    supplierCost: orders.supplierCost,
    rateType: orders.rateType,
    dropiOrderId: orders.dropiOrderId,
    dropiStatus: orders.dropiStatus,
    carrier: orders.carrier,
    trackingCode: orders.trackingCode,
    uploadError: orders.uploadError,
    uploadAttempts: orders.uploadAttempts,
    uploadedAt: orders.uploadedAt,
    risk: orders.risk,
    courier: orders.courier,
    notes: orders.notes,
    conversationId: orders.conversationId,
    contactName: contacts.name,
    contactPhone: contacts.phone,
    createdAt: orders.createdAt,
    updatedAt: orders.updatedAt,
  };

  /**
   * Pedidos de la tienda (los creados en Selichat; de Dropi solo se sincroniza su estado).
   * `desde`/`hasta` (fechas ISO) acotan por fecha de creación para la vista Lista.
   *
   * Con días de la tienda (`desdeDia`/`hastaDia`, AAAA-MM-DD):
   *  - vista=lista: los creados en esos días.
   *  - vista=tablero: todos los que siguen en curso (sin importar la fecha) y, de los
   *    terminados (entregado, devolución, cancelado), los que terminaron en esos días.
   * `q` (2+ letras) busca por nombre, teléfono, ciudad o #Dropi en todo el historial.
   */
  app.get<{
    Querystring: {
      stage?: string;
      desde?: string;
      hasta?: string;
      desdeDia?: string;
      hastaDia?: string;
      vista?: string;
      q?: string;
    };
  }>("/api/orders", { preHandler: anyMember }, async (req) => {
    const stages = (req.query.stage ?? "")
      .split(",")
      .filter((s): s is OrderStage => ORDER_STAGE_KEYS.includes(s as OrderStage));
    const dateOf = (v?: string) => {
      const t = v ? Date.parse(v) : Number.NaN;
      return Number.isNaN(t) ? null : new Date(t);
    };
    const from = dateOf(req.query.desde);
    const to = dateOf(req.query.hasta);
    const needle = (req.query.q ?? "").trim().slice(0, 80);
    const hasDays = isDay(req.query.desdeDia) && isDay(req.query.hastaDia);
    return withTenant(db, req.ctx.tenantId, async (tx) => {
      // Inventario propio: los apartados vencidos se cancelan y liberan su stock.
      const store = await loadStore(tx);
      if (store.mode === "propio") await expireHolds(tx, store);
      let byDay: ReturnType<typeof sql> | undefined;
      if (needle.length < 2 && hasDays) {
        const [st] = await tx.select({ tz: tenantSettings.timezone }).from(tenantSettings);
        const tz = st?.tz || "America/Guayaquil";
        const [a, b] =
          String(req.query.desdeDia) <= String(req.query.hastaDia)
            ? [req.query.desdeDia, req.query.hastaDia]
            : [req.query.hastaDia, req.query.desdeDia];
        const inDays = (col: unknown) =>
          sql`(${col} >= ((${a}::date)::timestamp at time zone ${tz}) and ${col} < ((${b}::date + 1)::timestamp at time zone ${tz}))`;
        byDay =
          req.query.vista === "tablero"
            ? sql`(${orders.stage} not in ('entregado', 'devolucion', 'cancelado') or ${inDays(
                sql`coalesce((select max(e.created_at) from order_events e where e.order_id = ${orders.id} and e.stage = ${orders.stage}), ${orders.updatedAt})`,
              )})`
            : inDays(orders.createdAt);
      }
      // Sin mayúsculas ni tildes: «jose» encuentra a «José».
      const plain = needle
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
      const like = `%${plain.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      // Teléfono escrito como 0991…, +593 991… o con espacios: se guarda sin el 0 ni el 593.
      const digits = /^[+\d\s()-]+$/.test(needle) ? needle.replace(/\D/g, "") : "";
      const phone = digits.replace(/^(593|0)/, "");
      const search =
        needle.length >= 2
          ? sql`(translate(lower(concat_ws(' ', ${orders.customer}->>'nombre', ${orders.customer}->>'apellido', ${orders.customer}->>'telefono', ${orders.customer}->>'ciudad', ${orders.dropiOrderId}, ${contacts.phone})), ${ACCENTS}, ${PLAIN}) like ${like}${
              phone.length >= 4
                ? sql` or concat_ws(' ', ${orders.customer}->>'telefono', ${contacts.phone}) like ${`%${phone}%`}`
                : sql``
            })`
          : undefined;
      return tx
        .select(selectOrder)
        .from(orders)
        .leftJoin(contacts, eq(contacts.id, orders.contactId))
        .where(
          and(
            stages.length ? inArray(orders.stage, stages) : undefined,
            search,
            search ? undefined : byDay,
            !search && !byDay && from ? gte(orders.createdAt, from) : undefined,
            !search && !byDay && to ? lt(orders.createdAt, to) : undefined,
          ),
        )
        .orderBy(desc(orders.createdAt))
        .limit(search ? 200 : from || byDay ? ORDERS_RANGE_LIMIT : ORDERS_LIMIT);
    });
  });

  /** Cotiza el envío con los datos del formulario (antes de crear o de subir el pedido). */
  app.post("/api/orders/quote", { preHandler: anyMember }, async (req, reply) => {
    const body = manualOrderBase
      .omit({ upload: true })
      .superRefine(needsAddress)
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        detail: body.error.issues[0]?.message,
        issues: body.error.issues,
      });
    try {
      return await quoteManual(deps, req.ctx.tenantId, body.data);
    } catch (e) {
      if (e instanceof OrderError)
        return reply.code(409).send({ error: "no_se_puede", message: e.message });
      return reply.code(502).send({
        error: "dropi_no_responde",
        message: `Dropi no respondió la cotización: ${(e as Error).message}`.slice(0, 300),
      });
    }
  });

  /** Pedido ingresado a mano (llamada, local, otra red social). */
  app.post("/api/orders", { preHandler: anyMember }, async (req, reply) => {
    const body = manualOrder.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        detail: body.error.issues[0]?.message,
        issues: body.error.issues,
      });
    const { upload, ...input } = body.data;
    try {
      const order = await createManualOrder(db, req.ctx.tenantId, input);
      // Inventario propio: el pedido queda apartado; nunca se sube a Dropi.
      const result =
        upload && LOCAL_STAGES.includes(order.stage as OrderStage)
          ? await uploadOrder(deps, req.ctx.tenantId, order.id, { actor: "humano" })
          : null;
      return reply.code(201).send({ result, order: await loadOrder(req.ctx.tenantId, order.id) });
    } catch (e) {
      if (e instanceof OrderError)
        return reply.code(409).send({ error: "no_se_puede", message: e.message });
      throw e;
    }
  });

  /** Corrige un pedido que aún no está en Dropi y, si se pide, lo sube con los datos nuevos. */
  app.put<{ Params: { id: string } }>(
    "/api/orders/:id",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = manualOrderBase
        .omit({ conversationId: true })
        .superRefine(needsAddress)
        .safeParse(req.body);
      if (!body.success)
        return reply.code(400).send({
          error: "datos_invalidos",
          detail: body.error.issues[0]?.message,
          issues: body.error.issues,
        });
      const { upload, ...input } = body.data;
      try {
        await updateManualOrder(db, req.ctx.tenantId, req.params.id, input);
        const result = upload
          ? await uploadOrder(deps, req.ctx.tenantId, req.params.id, { actor: "humano" })
          : null;
        return { result, order: await loadOrder(req.ctx.tenantId, req.params.id) };
      } catch (e) {
        if (e instanceof OrderError)
          return reply.code(409).send({ error: "no_se_puede", message: e.message });
        throw e;
      }
    },
  );

  /**
   * Catálogo de Dropi para importar productos: por nombre o por ID (con token, solo por ID).
   * `unavailable`: sin Dropi conectado o la cuenta no permite buscar.
   */
  app.get<{ Querystring: { q?: string } }>(
    "/api/dropi/products",
    { preHandler: anyMember },
    async (req, reply) => {
      const q = (req.query.q ?? "").trim().slice(0, 80);
      if (q.length < 2) return reply.code(400).send({ error: "busqueda_corta" });
      const dropi = await loadDropi(deps, req.ctx.tenantId).catch(() => null);
      if (!dropi) return { products: [], mode: null, unavailable: "sin_dropi" };
      const search = dropi.client.searchProducts?.bind(dropi.client);
      if (!search) return { products: [], mode: dropi.client.mode, unavailable: "sin_busqueda" };
      try {
        const products = await search(q);
        return { products, mode: dropi.client.mode };
      } catch (e) {
        req.log.warn({ err: e }, "no se pudo buscar en el catálogo de Dropi");
        return reply.code(502).send({
          error: "dropi_no_responde",
          message: e instanceof DropiError ? e.message : "Dropi no respondió. Intenta de nuevo.",
        });
      }
    },
  );

  /** Provincias y ciudades de Dropi para el formulario de pedido (ciudad según provincia). */
  app.get("/api/places", { preHandler: anyMember }, async (req, reply) => {
    try {
      const places = await listPlaces(deps, req.ctx.tenantId);
      return places ?? { departments: [], cities: [], unavailable: "sin_dropi" };
    } catch (e) {
      req.log.warn({ err: e }, "no se pudieron leer las ciudades de Dropi");
      return reply.code(502).send({
        error: "dropi_no_responde",
        detail: "Dropi no devolvió las provincias y ciudades. Intenta de nuevo en un momento.",
      });
    }
  });

  // Dropi y el directorio a veces nombran distinto la ciudad («Santo Domingo de los…»).
  const directoryCity = (ciudad: string) =>
    deCiudad(ciudad, true).length ? ciudad : (ciudadDe(ciudad) ?? ciudad);
  const agencyOption = (a: Agency) => ({
    registro: a.registro,
    // Nombre tal cual en Servientrega (QUITO_GUAJALO): así lo reconocen logística y el bot.
    nombre: a.nombre,
    nombreCorto: a.nombreCorto,
    sector: a.sector,
    direccion: a.direccion,
    horario: a.horario,
  });

  /** Agencias Servientrega con retiro en la ciudad (directorio local), para el pedido manual. */
  app.get<{ Querystring: { ciudad?: string } }>(
    "/api/agencies",
    { preHandler: anyMember },
    async (req) => {
      const ciudad = (req.query.ciudad ?? "").trim();
      const mode = await agencyMode(db, req.ctx.tenantId, deps.encryptionKey);
      const agencies = ciudad ? deCiudad(directoryCity(ciudad), true).map(agencyOption) : [];
      return { mode, agencies };
    },
  );

  /**
   * Agencias con retiro más cercanas a las calles o la referencia que escribe el asesor en el
   * pedido manual (como las busca el bot). Solo sale la referencia + la ciudad al mapa.
   */
  app.get<{ Querystring: { ciudad?: string; q?: string } }>(
    "/api/agencies/near",
    { preHandler: anyMember },
    async (req) => {
      const ciudad = (req.query.ciudad ?? "").trim();
      const q = (req.query.q ?? "").trim().slice(0, 160);
      if (!ciudad || q.length < 3) return { punto: "", agencies: [] };
      const r = await agenciesByReference(directoryCity(ciudad), q, opts.geocoder ?? null);
      return {
        punto: r.punto,
        agencies: r.agencias.map((a) => ({
          ...agencyOption(a),
          distanciaKm: a.distanciaKm ?? null,
        })),
      };
    },
  );

  /** Último pedido creado: el panel lo consulta para avisar en el escritorio. */
  app.get("/api/orders/latest", { preHandler: anyMember }, async (req) => {
    const [o] = await withTenant(db, req.ctx.tenantId, (tx) =>
      tx
        .select({
          id: orders.id,
          customer: orders.customer,
          total: orders.total,
          currency: orders.currency,
          source: orders.source,
          createdAt: orders.createdAt,
        })
        .from(orders)
        .orderBy(desc(orders.createdAt))
        .limit(1),
    );
    return { order: o ?? null };
  });

  const loadOrder = (tenantId: string, id: string) =>
    withTenant(db, tenantId, async (tx) => {
      const [order] = await tx
        .select(selectOrder)
        .from(orders)
        .leftJoin(contacts, eq(contacts.id, orders.contactId))
        .where(eq(orders.id, id));
      if (!order) return null;
      const events = await tx
        .select()
        .from(orderEvents)
        .where(eq(orderEvents.orderId, id))
        .orderBy(desc(orderEvents.createdAt))
        .limit(100);
      return { ...order, events };
    });

  app.get<{ Params: { id: string } }>(
    "/api/orders/:id",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const o = await loadOrder(req.ctx.tenantId, req.params.id);
      return o ?? reply.code(404).send({ error: "no_existe" });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/orders/:id",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const parsed = orderPatch.safeParse(req.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "datos_invalidos", issues: parsed.error.issues });
      const p = parsed.data;
      const res = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [o] = await tx.select().from(orders).where(eq(orders.id, req.params.id));
        if (!o) return { code: 404, error: "no_existe" } as const;
        // Inventario propio (apartado, por entregar, por enviar): se edita y cancela aquí.
        const own = !o.dropiOrderId && OWN_STOCK_STAGES.includes(o.stage as OrderStage);
        const local = own || LOCAL_STAGES.includes(o.stage as OrderStage);
        if (!local && (p.customer || p.rateType || p.cancel))
          return {
            code: 409,
            error: "ya_en_dropi",
            message: "El pedido ya está en Dropi: cámbialo o cancélalo desde Dropi.",
          } as const;
        // El teléfono se guarda nacional (sin 593 ni 0), igual que al crear el pedido.
        const customer = p.customer ? { ...p.customer } : undefined;
        if (customer?.telefono) {
          const [st] = await tx.select({ country: tenantSettings.country }).from(tenantSettings);
          customer.telefono = nationalPhone(customer.telefono, countryOf(st));
        }
        await tx
          .update(orders)
          .set({
            ...(customer ? { customer: { ...o.customer, ...customer } } : {}),
            ...(p.notes !== undefined ? { notes: p.notes } : {}),
            ...(p.rateType ? { rateType: p.rateType } : {}),
            ...(p.cancel ? { stage: "cancelado" } : {}),
            ...(p.supplierCost !== undefined ? { supplierCost: p.supplierCost } : {}),
            ...(p.shippingCost !== undefined ? { shippingCost: p.shippingCost } : {}),
          })
          .where(eq(orders.id, o.id));
        if (p.cancel && own) await releaseForOrder(tx, o.id, req.ctx.userId);
        // Cancelado y sin otro pedido vivo: el lead queda perdido.
        if (p.cancel && o.conversationId) {
          const [other] = await tx
            .select({ id: orders.id })
            .from(orders)
            .where(
              and(
                eq(orders.conversationId, o.conversationId),
                sql`${orders.stage} <> 'cancelado'`,
                sql`${orders.id} <> ${o.id}`,
              ),
            )
            .limit(1);
          if (!other)
            await advanceLead(tx, o.conversationId, "perdido", {
              force: true,
              lostReason: "cancelo",
            });
        }
        await tx.insert(orderEvents).values({
          orderId: o.id,
          source: "humano",
          stage: p.cancel ? "cancelado" : o.stage,
          message: p.cancel
            ? "Pedido cancelado por un asesor."
            : p.supplierCost !== undefined || p.shippingCost !== undefined
              ? "Costos del pedido editados a mano."
              : "Datos del pedido editados.",
          payload: { by: req.ctx.userId, ...p },
        });
        return { code: 200 } as const;
      });
      if (res.code !== 200) return reply.code(res.code).send(res);
      return loadOrder(req.ctx.tenantId, req.params.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/upload",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = z.object({ force: z.boolean().optional() }).safeParse(req.body ?? {});
      const force = body.success && body.data.force === true;
      // Saltar la regla de riesgo es decisión de dueños/administradores.
      if (force && !["owner", "admin"].includes(req.ctx.role))
        return reply.code(403).send({ error: "rol_insuficiente" });
      const result = await uploadOrder(deps, req.ctx.tenantId, req.params.id, {
        force,
        actor: "humano",
      });
      const order = await loadOrder(req.ctx.tenantId, req.params.id);
      if (!order) return reply.code(404).send({ error: "no_existe" });
      return { result, order };
    },
  );

  /**
   * Vincula un pedido creado fuera del chat a la conversación de WhatsApp: la indicada o, sin
   * ella, la más reciente del teléfono del pedido. Desde ahí recibe los avisos y mueve el lead.
   */
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/conversation",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = z.object({ conversationId: z.uuid().optional() }).safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
      const r = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const res = await linkOrderToConversation(tx, req.params.id, body.data.conversationId);
        if (res.ok)
          await tx.insert(orderEvents).values({
            orderId: req.params.id,
            source: "humano",
            stage: res.stage,
            message: "Pedido vinculado a la conversación de WhatsApp por un asesor.",
            payload: { by: req.ctx.userId, conversationId: res.conversationId },
          });
        return res;
      });
      if (!r.ok) return reply.code(r.code).send({ error: r.error, message: r.message });
      opts.onWebOrder?.(req.ctx.tenantId, r.conversationId);
      return loadOrder(req.ctx.tenantId, req.params.id);
    },
  );

  /** Pedido creado por un asesor con los datos que juntó la conversación. */
  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/order",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      try {
        const { order, created } = await createOrderFromConversation(
          db,
          req.ctx.tenantId,
          req.params.id,
          { source: "humano" },
        );
        return reply.code(created ? 201 : 200).send(await loadOrder(req.ctx.tenantId, order.id));
      } catch (e) {
        if (e instanceof OrderError)
          return reply.code(409).send({ error: "no_se_puede", message: e.message });
        throw e;
      }
    },
  );

  /** Último pedido de una conversación (para la bandeja). */
  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/order",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const [o] = await withTenant(db, req.ctx.tenantId, (tx) =>
        tx
          .select({
            id: orders.id,
            stage: orders.stage,
            dropiOrderId: orders.dropiOrderId,
            uploadError: orders.uploadError,
            items: orders.items,
            total: orders.total,
            currency: orders.currency,
            rateType: orders.rateType,
            trackingCode: orders.trackingCode,
            carrier: orders.carrier,
            supplierCost: orders.supplierCost,
            shippingCost: orders.shippingCost,
            customer: orders.customer,
            // Con la tabla explícita: en un select de una sola tabla drizzle no la antepone y
            // «id» se resolvería contra order_events.
            stageSince: sql<
              string | null
            >`(select max(e.created_at) from order_events e where e.order_id = "orders"."id" and e.stage = "orders"."stage" and e.source = 'dropi')`,
          })
          .from(orders)
          .where(eq(orders.conversationId, req.params.id))
          .orderBy(desc(orders.createdAt))
          .limit(1),
      );
      return { order: o ?? null };
    },
  );

  /**
   * Valores para llenar una plantilla desde el chat, en el orden de las plantillas de avisos
   * ({{1}} nombre, {{2}} producto, {{3}} guía, {{4}} agencia, {{5}} ciudad, {{6}} seguimiento),
   * sacados del último pedido de la conversación. Sin pedido, solo el nombre del contacto.
   */
  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/template-vars",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const tenantId = req.ctx.tenantId;
      const found = await withTenant(db, tenantId, async (tx) => {
        const [c] = await tx
          .select({ name: contacts.name, profileName: contacts.profileName })
          .from(conversations)
          .innerJoin(contacts, eq(contacts.id, conversations.contactId))
          .where(eq(conversations.id, req.params.id));
        if (!c) return null;
        const [o] = await tx
          .select()
          .from(orders)
          .where(eq(orders.conversationId, req.params.id))
          .orderBy(desc(orders.createdAt))
          .limit(1);
        return { c, o };
      });
      if (!found) return reply.code(404).send({ error: "no_existe" });
      const { c, o } = found;
      const dropi = await loadDropi(deps, tenantId).catch(() => null);
      const nombre =
        (o?.customer.nombre || c.name || c.profileName || "").trim().split(/\s+/)[0] ?? "";
      const vars = o
        ? noticeVars(o, {
            nombre,
            tienda: await storeName(db, tenantId),
            trackingUrl: dropi?.config.options.notices.trackingUrl ?? "",
          })
        : { nombre };
      const label = (k: string) => NOTICE_VARIABLES.find((v) => v.key === k)?.label ?? k;
      return {
        hasOrder: Boolean(o),
        fields: NOTICE_TEMPLATE_PARAMS.map((k) => ({
          key: k,
          label: label(k),
          value: (vars as Record<string, string>)[k] ?? "",
        })),
      };
    },
  );

  /**
   * Huella: pedidos del teléfono en esta tienda y en Dropi. La consulta a Dropi tiene
   * caché (huella global 6 h por teléfono; historial de la tienda compartido).
   */
  const fingerprintOf = async (tenantId: string, phone: string, stages: string[]) => {
    const count = (st: string) => stages.filter((x) => x === st).length;
    const local = {
      orders: stages.length,
      delivered: count("entregado"),
      returned: count("devolucion"),
      cancelled: count("cancelado"),
    };
    const dropi = await loadDropi(deps, tenantId);
    if (!dropi) return { local, dropi: null, dropiConnected: false };
    try {
      if (dropi.client.fingerprint)
        return {
          local,
          dropi: null,
          global: await dropi.client.fingerprint(phone),
          dropiConnected: true,
        };
      return { local, dropi: await buyerHistory(dropi.client, phone), dropiConnected: true };
    } catch (e) {
      return {
        local,
        dropi: null,
        dropiConnected: true,
        dropiError: e instanceof DropiError ? e.message : "No se pudo consultar Dropi.",
      };
    }
  };

  /** Huella por teléfono (formulario de pedido manual): se consulta al terminar de escribirlo. */
  app.get<{ Querystring: { phone?: string } }>(
    "/api/fingerprint",
    { preHandler: anyMember },
    async (req, reply) => {
      const { tenantId } = req.ctx;
      const res = await withTenant(db, tenantId, async (tx) => {
        const [settings] = await tx.select().from(tenantSettings);
        const country = (
          settings?.country && settings.country in DROPI_COUNTRIES ? settings.country : "EC"
        ) as DropiCountry;
        const national = nationalPhone(req.query.phone ?? "", country);
        if (national.length < 8) return null;
        const phone = DROPI_COUNTRIES[country].dial + national;
        const mine = await tx
          .select({ stage: orders.stage })
          .from(orders)
          .innerJoin(contacts, eq(contacts.id, orders.contactId))
          .where(eq(contacts.phone, phone));
        return { phone, stages: mine.map((m) => m.stage) };
      });
      if (!res)
        return reply.code(400).send({ error: "telefono_invalido", detail: "Teléfono incompleto." });
      return fingerprintOf(tenantId, res.phone, res.stages);
    },
  );

  /** Huella del cliente para la ficha: sus pedidos en esta tienda y en Dropi. */
  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/fingerprint",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const { tenantId } = req.ctx;
      const row = await withTenant(db, tenantId, async (tx) => {
        const [c] = await tx
          .select({ contactId: conversations.contactId, phone: contacts.phone })
          .from(conversations)
          .innerJoin(contacts, eq(contacts.id, conversations.contactId))
          .where(eq(conversations.id, req.params.id));
        if (!c) return null;
        const mine = await tx
          .select({ stage: orders.stage })
          .from(orders)
          .where(eq(orders.contactId, c.contactId));
        return { phone: c.phone, stages: mine.map((m) => m.stage) };
      });
      if (!row) return reply.code(404).send({ error: "no_existe" });
      return fingerprintOf(tenantId, row.phone, row.stages);
    },
  );
}
