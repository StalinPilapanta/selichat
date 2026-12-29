/**
 * Novedades de Servientrega leídas del rastreo público.
 *
 * Dropi solo dice «NOVEDAD»; el rastreo dice el motivo y qué pasó después:
 *
 *   2026-12-23 07:42  DEVUELTO          Demorado por Condiciones Climatologicas Adversas  ← motivo
 *   2026-12-23 17:02  EN PROCESAMIENTO  Ingresando en Agencia DURAN_5 DE JUNIO …       ← en agencia
 *   2026-12-28 10:52  EN PROCESAMIENTO  Novedad en CS                                  ← sin detalle
 *
 * «DEVUELTO» es la categoría que Servientrega pone a las incidencias, no una devolución: el
 * paquete puede seguir su camino. Si después del motivo entra a una agencia, el pedido pasa a
 * «En agencia» (con la hora del rastreo) para que empiecen el aviso de retiro, los
 * recordatorios y las llamadas, aunque Dropi siga marcando la novedad.
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import { and, eq, sql } from "drizzle-orm";
import {
  agencyOfMove,
  fetchTracking,
  type TrackingMove,
} from "../carriers/servientrega-tracking.js";
import { syncLeadFromOrder } from "../services/leads.js";

const { orders, orderEvents } = schema;
type OrderRow = typeof orders.$inferSelect;
type OrderCourier = NonNullable<OrderRow["courier"]>;

/** Cada cuánto se vuelve a consultar el rastreo de un pedido en novedad. */
const CHECK_EVERY_MS = 2 * 3600_000;

const sentence = (t: string) => {
  const s = t.trim().toLowerCase();
  return s ? s[0]?.toUpperCase() + s.slice(1) : "";
};

export interface CourierReading {
  lastMove: TrackingMove | null;
  /** Motivo de la última novedad (movimiento «DEVUELTO»). */
  novedad: TrackingMove | null;
  /** Marca «Novedad …» sin detalle, posterior al motivo. */
  review: TrackingMove | null;
  /** Entrada a una agencia posterior a la novedad (el paquete está ahí). */
  agency: { name: string; at: Date } | null;
}

/** Lee los movimientos (del más reciente al más antiguo). */
export function readCourier(moves: TrackingMove[]): CourierReading {
  const novedad = moves.find((m) => /^devuelto$/i.test(m.status.trim())) ?? null;
  const after = (m: TrackingMove) => !novedad || m.at.getTime() > novedad.at.getTime();
  const review = moves.find((m) => /^novedad\b/i.test(m.text.trim()) && after(m)) ?? null;
  const entry = moves.find((m) => agencyOfMove(m.text));
  const agency =
    entry && after(entry) ? { name: agencyOfMove(entry.text) ?? "", at: entry.at } : null;
  return { lastMove: moves[0] ?? null, novedad, review, agency };
}

const isServientrega = (o: Pick<OrderRow, "carrier" | "customer">) =>
  /servientrega/i.test(o.carrier ?? "") || (!o.carrier && Boolean(o.customer.agencia));

const iso = (m: { text: string; at: Date } | null) =>
  m ? { text: m.text, at: m.at.toISOString() } : null;

/** Guarda la lectura en el pedido; deja eventos cuando aparece algo nuevo. */
async function applyReading(tx: Tx, o: OrderRow, r: CourierReading, now: Date) {
  const prev = o.courier;
  const courier: OrderCourier = {
    checkedAt: now.toISOString(),
    lastMove: iso(r.lastMove),
    novedad: r.novedad
      ? { text: sentence(r.novedad.text), at: r.novedad.at.toISOString() }
      : (prev?.novedad ?? null),
    review: iso(r.review),
    agency: r.agency ? { name: r.agency.name, at: r.agency.at.toISOString() } : null,
  };
  // Solo retiro en agencia: a domicilio el paquete también pasa por agencias en el camino.
  const moveToAgency = o.stage === "novedad" && Boolean(r.agency) && Boolean(o.customer.agencia);
  await tx
    .update(orders)
    .set({ courier, ...(moveToAgency ? { stage: "en_oficina" } : {}) })
    .where(eq(orders.id, o.id));

  if (courier.novedad && courier.novedad.at !== prev?.novedad?.at)
    await tx.insert(orderEvents).values({
      orderId: o.id,
      source: "sistema",
      stage: o.stage,
      message: `Motivo de la novedad según el rastreo de Servientrega: ${courier.novedad.text}.`,
      payload: { rastreo: "novedad", motivo: courier.novedad.text },
    });
  if (courier.review && courier.review.at !== prev?.review?.at)
    await tx.insert(orderEvents).values({
      orderId: o.id,
      source: "sistema",
      stage: moveToAgency ? "en_oficina" : o.stage,
      message: `Servientrega registró «${courier.review.text}» sin detalle: revisa el pedido con la agencia.`,
      payload: { rastreo: "revisar", marca: courier.review.text },
    });
  if (moveToAgency && r.agency) {
    // Llegada a la agencia: con esta hora cuentan los días, los recordatorios y las llamadas.
    await tx.insert(orderEvents).values({
      orderId: o.id,
      source: "dropi",
      stage: "en_oficina",
      rawStatus: o.dropiStatus,
      message: `En agencia ${r.agency.name} según el rastreo de Servientrega (Dropi sigue marcando novedad${courier.novedad ? `: ${courier.novedad.text}` : ""}).`,
      payload: { rastreo: "agencia", agencia: r.agency.name },
      createdAt: r.agency.at,
    });
    if (o.conversationId) await syncLeadFromOrder(tx, o.conversationId, "en_oficina");
  }
  return { courier, movedToAgency: moveToAgency };
}

/**
 * Consulta el rastreo de un pedido en novedad (de Servientrega) y lo guarda. Devuelve si pasó a
 * «En agencia». Si Servientrega no responde, lanza.
 */
export async function refreshCourier(
  deps: { db: Database; fetchImpl?: typeof fetch; now?: Date },
  tenantId: string,
  orderId: string,
) {
  const now = deps.now ?? new Date();
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (!o?.trackingCode || o.stage !== "novedad" || !isServientrega(o))
    return { movedToAgency: false };
  const moves = await fetchTracking(o.trackingCode, deps.fetchImpl);
  return withTenant(deps.db, tenantId, async (tx) => {
    const [cur] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
    if (cur?.stage !== "novedad") return { movedToAgency: false };
    const r = await applyReading(tx, cur, readCourier(moves), now);
    return { movedToAgency: r.movedToAgency };
  });
}

/**
 * Pasada periódica: pedidos en novedad de Servientrega, como mucho cada 2 h por pedido.
 * `onAgency` se llama con los que pasaron a «En agencia» (aviso de retiro).
 */
export async function checkNovelties(deps: {
  db: Database;
  fetchImpl?: typeof fetch;
  onAgency?: (tenantId: string, orderId: string) => Promise<unknown>;
  now?: Date;
  log?: { warn: (o: object, m: string) => void };
  tenantIds?: string[];
}) {
  const now = deps.now ?? new Date();
  const tenants = deps.tenantIds
    ? deps.tenantIds.map((tenantId) => ({ tenantId }))
    : await deps.db.select({ tenantId: schema.dropiRoutes.tenantId }).from(schema.dropiRoutes);
  let moved = 0;
  for (const { tenantId } of tenants) {
    const list = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ id: orders.id, courier: orders.courier })
        .from(orders)
        .where(and(eq(orders.stage, "novedad"), sql`${orders.trackingCode} is not null`))
        .limit(100),
    );
    for (const o of list) {
      const at = o.courier?.checkedAt;
      if (at && now.getTime() - new Date(at).getTime() < CHECK_EVERY_MS) continue;
      try {
        const r = await refreshCourier({ ...deps, now }, tenantId, o.id);
        if (r.movedToAgency) {
          moved++;
          await deps.onAgency?.(tenantId, o.id);
        }
      } catch (err) {
        deps.log?.warn(
          { err: (err as Error).message, orderId: o.id },
          "no se pudo leer el rastreo",
        );
      }
    }
  }
  return { moved };
}
