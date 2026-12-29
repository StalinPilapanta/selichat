/**
 * Inicio del panel: cómo va la tienda (ventas, entregas, envíos en curso), qué requiere
 * atención y qué falta configurar. Una sola consulta por bloque, todo bajo RLS.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import {
  businessTypeOf,
  enabledDeliveries,
  locationReady,
  ORDER_STAGE_KEYS,
  type OrderStage,
  OWN_STOCK_STAGES,
  orderProfit,
} from "@chatea/shared";
import { and, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Auth } from "../auth.js";
import { readDropiConfig } from "../orders/service.js";
import { requireTenant } from "../plugins/tenant.js";
import { CHANNEL_ARCHIVED } from "../whatsapp/archived.js";

/** Estado y primer paso «Conecta WhatsApp»: Messenger e Instagram no cuentan. */
const WHATSAPP_KINDS = ["whatsapp", "whatsapp_qr"];

const {
  orders,
  conversations,
  channels,
  products,
  aiProviders,
  integrations,
  tenantSettings,
  member,
} = schema;

/** Días en la agencia sin retirar a partir de los cuales hay que llamar al cliente. */
export const AGENCY_ALERT_DAYS = 2;

const num = (v: unknown) => Number(v ?? 0) || 0;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Rango más largo que acepta el Inicio (un año y algo). */
const MAX_RANGE_DAYS = 400;

/** AAAA-MM-DD de hoy en la zona horaria de la tienda. */
export function localDay(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Rango del Inicio (días de la tienda, ambos incluidos). Sin fechas o con fechas inválidas
 * es «hoy»; si vienen al revés se ordenan; nunca más de MAX_RANGE_DAYS.
 */
export function parseRange(q: { desde?: unknown; hasta?: unknown }, today: string) {
  const ok = (v: unknown) =>
    typeof v === "string" && DAY_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
      ? v
      : null;
  let from = ok(q.desde) ?? ok(q.hasta) ?? today;
  let to = ok(q.hasta) ?? from;
  if (from > to) [from, to] = [to, from];
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000;
  if (days >= MAX_RANGE_DAYS)
    from = new Date(Date.parse(`${to}T00:00:00Z`) - (MAX_RANGE_DAYS - 1) * 86400_000)
      .toISOString()
      .slice(0, 10);
  return { from, to };
}

/** Cuándo llegó el pedido a esa etapa: el primer evento con ella (o su última edición). */
const reachedAt = (stage: string) =>
  sql`coalesce((select min(e.created_at) from order_events e where e.order_id = ${orders.id} and e.stage = ${stage}), ${orders.updatedAt})`;

/** En agencia hace N días o más sin retirar (según el aviso de Dropi). */
const agencyOverdue = sql`${orders.stage} = 'en_oficina' and coalesce((select max(e.created_at) from order_events e where e.order_id = ${orders.id} and e.stage = 'en_oficina' and e.source = 'dropi'), ${orders.updatedAt}) < now() - make_interval(days => ${AGENCY_ALERT_DAYS})`;

export async function dashboardRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    encryptionKey: string;
    /** Completa de fondo los costos que falten para la ganancia (cada 10 minutos a lo más). */
    fillCosts?: (tenantId: string) => Promise<unknown>;
  },
) {
  const { auth, db } = opts;
  const costsAskedAt = new Map<string, number>();
  const askCosts = (tenantId: string) => {
    if (!opts.fillCosts) return;
    const last = costsAskedAt.get(tenantId) ?? 0;
    if (Date.now() - last < 10 * 60_000) return;
    costsAskedAt.set(tenantId, Date.now());
    void opts.fillCosts(tenantId).catch(() => null);
  };
  const anyMember = requireTenant(auth, db);

  /**
   * Lo que muestra el marco del panel en cada pantalla (menú, campana y estado de las
   * conexiones). Una sola consulta liviana: no llama a Meta, Dropi ni a la IA.
   */
  app.get("/api/nav", { preHandler: anyMember }, async (req) =>
    withTenant(db, req.ctx.tenantId, async (tx) => {
      const [[unread], [att], chans, dropiRow, [ai]] = await Promise.all([
        tx
          .select({ n: count() })
          .from(conversations)
          .where(
            and(
              eq(conversations.status, "abierta"),
              sql`${conversations.archivedAt} is null`,
              sql`${conversations.unreadCount} > 0`,
            ),
          ),
        tx
          .select({
            novedad: sql<number>`count(*) filter (where ${orders.stage} = 'novedad')::int`,
            uploadErrors: sql<number>`count(*) filter (where ${orders.stage} = 'error_subida')::int`,
            revision: sql<number>`count(*) filter (where ${orders.stage} = 'revision')::int`,
            agencyOverdue: sql<number>`count(*) filter (where ${agencyOverdue})::int`,
            toUpload: sql<number>`count(*) filter (where ${orders.stage} = 'pendiente_subida')::int`,
            ownStock: sql<number>`count(*) filter (where ${inArray(orders.stage, OWN_STOCK_STAGES)})::int`,
          })
          .from(orders)
          .where(
            inArray(orders.stage, [
              "novedad",
              "error_subida",
              "revision",
              "en_oficina",
              "pendiente_subida",
              ...OWN_STOCK_STAGES,
            ]),
          ),
        tx
          .select({ status: channels.status, lastError: channels.lastError })
          .from(channels)
          .where(
            and(inArray(channels.kind, WHATSAPP_KINDS), ne(channels.status, CHANNEL_ARCHIVED)),
          ),
        tx
          .select({ status: integrations.status, configEnc: integrations.configEnc })
          .from(integrations)
          .where(eq(integrations.kind, "dropi")),
        tx.select({ n: count() }).from(aiProviders),
      ]);

      type Conn = { state: "ok" | "error" | "off"; detail?: string };
      const whatsapp: Conn = !chans.length
        ? { state: "off" }
        : chans.some((c) => c.status === "error")
          ? { state: "error", detail: chans.find((c) => c.lastError)?.lastError ?? undefined }
          : { state: "ok" };
      let dropi: Conn = { state: "off" };
      const d = dropiRow[0];
      if (d?.status === "active") {
        let authError: string | undefined;
        try {
          authError = readDropiConfig(d.configEnc, opts.encryptionKey).authError;
        } catch {
          authError = "No se pudo leer la conexión.";
        }
        dropi = authError ? { state: "error", detail: authError } : { state: "ok" };
      }
      const attention = {
        novedad: num(att?.novedad),
        agencyOverdue: num(att?.agencyOverdue),
        uploadErrors: num(att?.uploadErrors),
        revision: num(att?.revision),
      };
      return {
        unread: num(unread?.n),
        attention,
        /** Pedidos que necesitan a alguien: el contador rojo de «Pedidos». */
        ordersAttention: Object.values(attention).reduce((a, b) => a + b, 0),
        /**
         * Contador de «Pedidos» en el menú: los que faltan subir a Dropi (pendientes, con error
         * o en revisión) y, con inventario propio, los apartados y por entregar o enviar.
         */
        pending: {
          count:
            num(att?.toUpload) + attention.uploadErrors + attention.revision + num(att?.ownStock),
          errors: attention.uploadErrors,
        },
        status: { whatsapp, dropi, ai: { state: num(ai?.n) > 0 ? "ok" : "off" } as Conn },
      };
    }),
  );

  /** Hoy en la tienda (AAAA-MM-DD) y su zona horaria: con esto el panel arma «Hoy», «Ayer»… */
  app.get("/api/today", { preHandler: anyMember }, async (req) =>
    withTenant(db, req.ctx.tenantId, async (tx) => {
      const [st] = await tx.select({ tz: tenantSettings.timezone }).from(tenantSettings);
      const timezone = st?.tz || "America/Guayaquil";
      return { today: localDay(timezone), timezone };
    }),
  );

  app.get("/api/dashboard", { preHandler: anyMember }, async (req) => {
    const { tenantId } = req.ctx;
    askCosts(tenantId);
    const team = await db
      .select({ n: count() })
      .from(member)
      .where(eq(member.organizationId, tenantId));
    const [org] = await db
      .select({ metadata: schema.organization.metadata })
      .from(schema.organization)
      .where(eq(schema.organization.id, tenantId));

    return withTenant(db, tenantId, async (tx) => {
      const [settings] = await tx.select().from(tenantSettings);
      const tz = settings?.timezone || "America/Guayaquil";
      // Inicio del día en la zona horaria de la tienda.
      const today = sql`(date_trunc('day', now() at time zone ${tz}) at time zone ${tz})`;
      const since30 = sql`now() - interval '30 days'`;
      const range = parseRange(req.query as Record<string, unknown>, localDay(tz));
      // [inicio del primer día, inicio del día siguiente al último) en la hora de la tienda.
      const rFrom = sql`((${range.from}::date)::timestamp at time zone ${tz})`;
      const rTo = sql`((${range.to}::date + 1)::timestamp at time zone ${tz})`;
      const inRange = (col: unknown) => sql`${col} >= ${rFrom} and ${col} < ${rTo}`;
      const deliveredAt = reachedAt("entregado");
      const returnedAt = reachedAt("devolucion");

      /** Ganancia de un pedido (total − proveedor − envío) y si se conocen los dos costos. */
      const profit = sql`(${orders.total} - ${orders.supplierCost} - ${orders.shippingCost})`;
      const known = sql`(${orders.supplierCost} is not null and ${orders.shippingCost} is not null)`;
      /** Suma de la ganancia y pedidos sin costos, con la misma condición que su monto. */
      const gain = (cond: ReturnType<typeof sql>) =>
        sql<string>`coalesce(sum(${profit}) filter (where ${cond} and ${known}), 0)`;
      const unknown = (cond: ReturnType<typeof sql>) =>
        sql<number>`count(*) filter (where ${cond} and not ${known})::int`;
      const all = sql`true`;
      const createdToday = sql`${orders.createdAt} >= ${today}`;
      const sold30 = sql`${orders.createdAt} >= ${since30} and ${orders.stage} <> 'cancelado'`;
      const delivered30 = sql`${orders.stage} = 'entregado' and ${orders.updatedAt} >= ${since30}`;
      const soldRange = sql`${inRange(orders.createdAt)} and ${orders.stage} <> 'cancelado'`;
      const deliveredRange = sql`${orders.stage} = 'entregado' and ${inRange(deliveredAt)}`;

      const [byStage, periods, inPeriod, agency, leads, recent, setup] = await Promise.all([
        tx
          .select({
            stage: orders.stage,
            n: count(),
            amount: sql<string>`coalesce(sum(${orders.total}), 0)`,
            profit: gain(all),
            profitMissing: unknown(all),
          })
          .from(orders)
          .groupBy(orders.stage),
        tx
          .select({
            todayOrders: sql<number>`count(*) filter (where ${orders.createdAt} >= ${today})::int`,
            todayAmount: sql<string>`coalesce(sum(${orders.total}) filter (where ${orders.createdAt} >= ${today}), 0)`,
            todayProfit: gain(createdToday),
            profit30: gain(sold30),
            deliveredProfit30: gain(delivered30),
            orders30: sql<number>`count(*) filter (where ${orders.createdAt} >= ${since30} and ${orders.stage} <> 'cancelado')::int`,
            amount30: sql<string>`coalesce(sum(${orders.total}) filter (where ${orders.createdAt} >= ${since30} and ${orders.stage} <> 'cancelado'), 0)`,
            delivered30: sql<number>`count(*) filter (where ${orders.stage} = 'entregado' and ${orders.updatedAt} >= ${since30})::int`,
            deliveredAmount30: sql<string>`coalesce(sum(${orders.total}) filter (where ${orders.stage} = 'entregado' and ${orders.updatedAt} >= ${since30}), 0)`,
            returned30: sql<number>`count(*) filter (where ${orders.stage} = 'devolucion' and ${orders.updatedAt} >= ${since30})::int`,
          })
          .from(orders),
        // Lo del rango elegido. Entregados y devueltos cuentan por el día en que pasaron.
        tx
          .select({
            orders: sql<number>`count(*) filter (where ${inRange(orders.createdAt)} and ${orders.stage} <> 'cancelado')::int`,
            amount: sql<string>`coalesce(sum(${orders.total}) filter (where ${inRange(orders.createdAt)} and ${orders.stage} <> 'cancelado'), 0)`,
            cancelled: sql<number>`count(*) filter (where ${inRange(orders.createdAt)} and ${orders.stage} = 'cancelado')::int`,
            delivered: sql<number>`count(*) filter (where ${orders.stage} = 'entregado' and ${inRange(deliveredAt)})::int`,
            deliveredAmount: sql<string>`coalesce(sum(${orders.total}) filter (where ${orders.stage} = 'entregado' and ${inRange(deliveredAt)}), 0)`,
            profit: gain(soldRange),
            profitMissing: unknown(soldRange),
            deliveredProfit: gain(deliveredRange),
            deliveredProfitMissing: unknown(deliveredRange),
            returned: sql<number>`count(*) filter (where ${orders.stage} = 'devolucion' and ${inRange(returnedAt)})::int`,
          })
          .from(orders)
          .where(
            sql`${inRange(orders.createdAt)} or ${orders.stage} in ('entregado', 'devolucion')`,
          ),
        // En agencia hace N días o más: Dropi registró la llegada y el cliente no retira.
        tx.select({ n: count() }).from(orders).where(agencyOverdue),
        tx
          .select({ n: count() })
          .from(conversations)
          .where(inArray(conversations.leadStage, ["interesado", "datos"])),
        tx
          .select({
            id: orders.id,
            stage: orders.stage,
            customer: orders.customer,
            items: orders.items,
            total: orders.total,
            supplierCost: orders.supplierCost,
            shippingCost: orders.shippingCost,
            currency: orders.currency,
            source: orders.source,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(inRange(orders.createdAt))
          .orderBy(desc(orders.createdAt))
          .limit(6),
        Promise.all([
          tx
            .select({ n: count() })
            .from(channels)
            .where(
              and(inArray(channels.kind, WHATSAPP_KINDS), ne(channels.status, CHANNEL_ARCHIVED)),
            ),
          tx.select({ n: count() }).from(products),
          tx.select({ n: count() }).from(aiProviders),
          tx.select({ n: count() }).from(integrations).where(eq(integrations.kind, "dropi")),
        ]),
      ]);

      type StageTotals = { count: number; amount: number; profit: number; profitMissing: number };
      const stages = Object.fromEntries(
        ORDER_STAGE_KEYS.map((k) => [k, { count: 0, amount: 0, profit: 0, profitMissing: 0 }]),
      ) as Record<OrderStage, StageTotals>;
      for (const r of byStage)
        if (r.stage in stages)
          stages[r.stage as OrderStage] = {
            count: num(r.n),
            amount: num(r.amount),
            profit: num(r.profit),
            profitMissing: num(r.profitMissing),
          };

      const p = periods[0];
      const r = inPeriod[0];
      const rDelivered = num(r?.delivered);
      const rReturned = num(r?.returned);
      const delivered = num(p?.delivered30);
      const returned = num(p?.returned30);
      const [ch, prod, ai, dropi] = setup;

      return {
        currency: settings?.currency || "USD",
        today: {
          orders: num(p?.todayOrders),
          amount: num(p?.todayAmount),
          profit: num(p?.todayProfit),
        },
        last30: {
          orders: num(p?.orders30),
          amount: num(p?.amount30),
          delivered,
          deliveredAmount: num(p?.deliveredAmount30),
          profit: num(p?.profit30),
          deliveredProfit: num(p?.deliveredProfit30),
          returned,
          /** Entregados sobre los que ya terminaron (entregados + devueltos); null sin datos. */
          deliveryRate: delivered + returned ? delivered / (delivered + returned) : null,
        },
        /** Lo del rango elegido (?desde=AAAA-MM-DD&hasta=AAAA-MM-DD; por defecto hoy). */
        range: {
          /** Hoy en la tienda: con esto el panel arma «Hoy», «Ayer», «Este mes»… */
          today: localDay(tz),
          from: range.from,
          to: range.to,
          orders: num(r?.orders),
          amount: num(r?.amount),
          cancelled: num(r?.cancelled),
          delivered: rDelivered,
          deliveredAmount: num(r?.deliveredAmount),
          /** Ganancia (sin envío ni proveedor) de lo vendido y de lo entregado; «Missing»: pedidos
           *  que no la suman porque no se conocen sus costos. */
          profit: num(r?.profit),
          profitMissing: num(r?.profitMissing),
          deliveredProfit: num(r?.deliveredProfit),
          deliveredProfitMissing: num(r?.deliveredProfitMissing),
          returned: rReturned,
          deliveryRate: rDelivered + rReturned ? rDelivered / (rDelivered + rReturned) : null,
        },
        stages,
        attention: {
          novedad: stages.novedad.count,
          agencyOverdue: num(agency[0]?.n),
          revision: stages.revision.count,
          uploadErrors: stages.error_subida.count,
          toUpload: stages.pendiente_subida.count,
        },
        leads: { open: num(leads[0]?.n) },
        recent: recent.map(({ supplierCost, shippingCost, ...o }) => ({
          ...o,
          profit: orderProfit({ total: o.total, supplierCost, shippingCost }),
        })),
        business: businessTypeOf(org?.metadata, settings?.inventoryMode),
        setup: {
          // Stock propio: al menos una forma de entrega y, si hay retiro, la ficha del local.
          delivery: Boolean(
            settings?.localDelivery &&
              enabledDeliveries(settings.localDelivery).length > 0 &&
              (!settings.localDelivery.local || locationReady(settings.storeLocation)),
          ),
          team: num(team[0]?.n) > 1,
          ai: num(ai[0]?.n) > 0,
          // Los ajustes nacen con la tienda: cuentan como hechos cuando alguien los guardó.
          settings: Boolean(
            settings && settings.updatedAt.getTime() - settings.createdAt.getTime() > 1000,
          ),
          products: num(prod[0]?.n) > 0,
          whatsapp: num(ch[0]?.n) > 0,
          dropi: num(dropi[0]?.n) > 0,
        },
      };
    });
  });
}
