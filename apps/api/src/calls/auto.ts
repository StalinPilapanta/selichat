/**
 * Llamadas automáticas de retiro en agencia (Integraciones → Llamadas y voz IA).
 *
 * - Primera llamada `firstDelayH` horas después de que el pedido llega a la agencia, si cae
 *   dentro del horario de llamadas; si cae de noche, al día siguiente a la hora `nextAt`.
 * - Las siguientes, otro día a la hora `nextAt`, hasta `max` llamadas por estadía en la agencia
 *   (cuentan también las de «Llamar con IA»).
 * - No se llama si ya retiró, ya no lo quiere o confirmó que retira (sin fecha, o con una fecha
 *   que todavía no pasa). Si dijo «voy el [fecha]» y la fecha pasó sin retirar, vuelve a tocar.
 * - Antes de cada llamada, si la ventana de 24 h del chat de la tienda está abierta, se le
 *   avisa por ahí que lo van a llamar (desde el otro número, el de llamadas).
 */
import { schema, type Tx, withTenant } from "@chatea/db";
import { type PickupStatus, renderNotice } from "@chatea/shared";
import { eq, sql } from "drizzle-orm";
import { inSendingHours } from "../agent/followups.js";
import { type AgencyOrder, dayIn, listAgencyOrders } from "../orders/agency.js";
import type { RealtimeBus } from "../realtime.js";
import { qrConversation, sendToConversation, type WaConfig } from "../whatsapp/service.js";
import {
  type AutoCalls,
  CallError,
  type CallsDeps,
  callsReady,
  loadCallsConfig,
  startPickupCall,
} from "./elevenlabs.js";

const { organization, tenantSettings, conversations, orderEvents, autoCallTenants } = schema;
const WINDOW_MS = 24 * 3600_000;
/** Como mucho tantas llamadas por tienda en cada pasada (no todas de golpe). */
const PER_PASS = 5;
const AUTO_BY = { id: "auto", name: "Llamada automática" };

/** Hora local HH:MM. */
const clock = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(d);

/** ¿Toca llamar ahora a este pedido? (reglas de arriba; `calls` = llamadas de esta estadía). */
export function autoCallDue(p: {
  now: Date;
  timeZone: string;
  s: Pick<AutoCalls, "start" | "end" | "firstDelayH" | "nextAt" | "max">;
  arrivedAt: string | null;
  status: PickupStatus;
  promisedFor: string | null;
  calls: string[];
}): boolean {
  const { now, timeZone: tz, s } = p;
  if (!p.arrivedAt) return false;
  if (p.status === "retirado" || p.status === "no_quiere") return false;
  if (p.calls.length >= s.max) return false;
  const hours = { start: s.start, end: s.end };
  if (!inSendingHours(hours, tz, now)) return false;
  const today = dayIn(now, tz);
  // Confirmó que retira: sin fecha o con fecha que aún no pasa, no se le llama.
  if (p.status === "confirmo" && (!p.promisedFor || p.promisedFor >= today)) return false;
  const hm = clock(now, tz);

  const last = p.calls.at(-1);
  if (last) return dayIn(last, tz) < today && hm >= s.nextAt;

  const target = new Date(new Date(p.arrivedAt).getTime() + s.firstDelayH * 3600_000);
  if (now < target) return false;
  // Las horas se cumplen dentro del horario: se llama en cuanto se cumplen.
  if (inSendingHours(hours, tz, target)) return true;
  // Se cumplen fuera del horario: a la hora de la siguiente llamada (de madrugada, ese mismo
  // día; de noche, el día siguiente).
  const targetDay = dayIn(target, tz);
  const sameDayMorning = targetDay === today && clock(target, tz) < s.start;
  return (targetDay < today || sameDayMorning) && hm >= s.nextAt;
}

export interface AutoCallsDeps extends CallsDeps {
  wa: WaConfig;
  bus: RealtimeBus;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

const firstName = (n: string) => n.trim().split(/\s+/)[0] ?? "";

/** Aviso previo por el chat de la tienda (solo dentro de la ventana de 24 h). */
async function preNotice(
  deps: AutoCallsDeps,
  tenantId: string,
  o: AgencyOrder,
  text: string,
  tienda: string,
) {
  if (!o.conversationId) return false;
  const convId = o.conversationId;
  const m = await withTenant(deps.db, tenantId, async (tx) => {
    const [c] = await tx
      .select({ lastInboundAt: conversations.lastInboundAt, qr: qrConversation })
      .from(conversations)
      .where(eq(conversations.id, convId));
    const open =
      c && (c.qr || (c.lastInboundAt && Date.now() - c.lastInboundAt.getTime() < WINDOW_MS));
    if (!open) return null;
    const body = renderNotice(text, { nombre: firstName(o.name), tienda }).trim();
    if (!body) return null;
    return sendToConversation(tx, deps.wa, convId, { kind: "text", body }, { kind: "sistema" });
  });
  if (m) deps.bus.publish(tenantId, { type: "message", conversationId: convId, messageId: m.id });
  return Boolean(m) && m?.status !== "fallido";
}

/** Tarea periódica: llama a los pedidos en agencia a los que les toca. */
export async function runAutoCalls(deps: AutoCallsDeps, now = new Date()) {
  const tenants = await deps.db.select({ id: autoCallTenants.tenantId }).from(autoCallTenants);
  let placed = 0;
  for (const { id: tenantId } of tenants) {
    const cfg = await loadCallsConfig(deps.db, tenantId, deps.encryptionKey).catch(() => null);
    if (!cfg?.auto.enabled || !callsReady(cfg)) continue;
    const s = cfg.auto;
    const { st, list } = await withTenant(deps.db, tenantId, async (tx) => {
      const [st] = await tx.select().from(tenantSettings);
      const tz = st?.timezone || "America/Guayaquil";
      return { st, list: await listAgencyOrders(tx, now.getTime(), tz) };
    });
    const tz = st?.timezone || "America/Guayaquil";
    const due = list.filter((o) =>
      autoCallDue({
        now,
        timeZone: tz,
        s,
        arrivedAt: o.arrivedAt,
        status: o.status,
        promisedFor: o.promisedFor,
        calls: o.callTimes,
      }),
    );
    if (!due.length) continue;
    const [org] = await deps.db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, tenantId));
    const tienda = st?.brandName?.trim() || org?.name || "";
    for (const o of due.slice(0, PER_PASS)) {
      try {
        if (s.preNotice) await preNotice(deps, tenantId, o, s.preNoticeText, tienda);
        await startPickupCall(deps, tenantId, o.id, AUTO_BY, now, { source: "sistema" });
        placed++;
      } catch (err) {
        if (err instanceof CallError && err.code === "llamada_reciente") continue;
        const message = err instanceof CallError ? err.message : (err as Error).message;
        deps.log?.warn({ tenantId, orderId: o.id, err: message }, "no salió la llamada automática");
        // Queda en el historial y cuenta como intento: no se reintenta en cada pasada.
        await withTenant(deps.db, tenantId, (tx) =>
          tx.insert(orderEvents).values({
            orderId: o.id,
            source: "sistema",
            stage: "en_oficina",
            message: `No salió la llamada automática: ${message}`,
            payload: {
              llamada: { estado: "iniciada", error: message, automatica: true },
              byName: AUTO_BY.name,
            },
          }),
        ).catch(() => null);
      }
    }
  }
  if (placed) deps.log?.info({ placed }, "llamadas automáticas de retiro");
  return { placed };
}

export interface CallStats {
  days: number;
  /** Llamadas que salieron y pedidos distintos a los que se llamó. */
  calls: number;
  called: number;
  /** Pedidos en que el cliente contestó (al menos una vez). */
  answered: number;
  /** De los llamados: ya retiraron (entregado o «ya retiró»), se devolvieron, siguen esperando. */
  pickedUp: number;
  returned: number;
  waiting: number;
  /** Llamadas que dejaron un problema para revisar. */
  alerts: number;
}

/** Resultados de las llamadas de los últimos `days` días. */
export async function callStats(tx: Tx, days: number, now = new Date()): Promise<CallStats> {
  const since = new Date(now.getTime() - days * 86400_000).toISOString();
  const [r] = (await tx.execute(sql`
    with placed as (
      select e.order_id from ${orderEvents} e
      where e.payload->'llamada'->>'estado' = 'iniciada' and e.payload->'llamada'->>'error' is null
        and e.created_at >= ${since}
    ), called as (select distinct order_id from placed)
    select
      (select count(*) from placed)::int as calls,
      (select count(*) from called)::int as called,
      (select count(distinct e.order_id) from ${orderEvents} e join called c on c.order_id = e.order_id
        where e.payload ? 'llamada' and e.payload->'seguimiento'->>'result' not in ('no_contesta', 'numero_errado')
          and e.created_at >= ${since})::int as answered,
      (select count(*) from ${schema.orders} o join called c on c.order_id = o.id
        where o.stage = 'entregado' or (o.stage = 'en_oficina' and o.pickup->>'status' = 'retirado'))::int as picked,
      (select count(*) from ${schema.orders} o join called c on c.order_id = o.id
        where o.stage = 'devolucion')::int as returned,
      (select count(*) from ${schema.orders} o join called c on c.order_id = o.id
        where o.stage = 'en_oficina' and coalesce(o.pickup->>'status', '') <> 'retirado')::int as waiting,
      (select count(*) from ${orderEvents} e
        where e.payload->'llamada'->>'alerta' is not null and e.created_at >= ${since})::int as alerts
  `)) as unknown as {
    calls: number;
    called: number;
    answered: number;
    picked: number;
    returned: number;
    waiting: number;
    alerts: number;
  }[];
  return {
    days,
    calls: r?.calls ?? 0,
    called: r?.called ?? 0,
    answered: r?.answered ?? 0,
    pickedUp: r?.picked ?? 0,
    returned: r?.returned ?? 0,
    waiting: r?.waiting ?? 0,
    alerts: r?.alerts ?? 0,
  };
}
