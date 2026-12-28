/**
 * Pedidos esperando en la agencia: lista para gestionar a quienes no retiran rápido.
 * Ordenados del que lleva más días al más reciente, con el estado de la gestión (avisado,
 * confirmó, no contesta…), el último aviso enviado y lo último que respondió el cliente.
 */
import { schema, type Tx } from "@chatea/db";
import {
  AGENCY_RETURN_DAYS,
  agencyDays,
  FOLLOWUP_CHANNEL,
  FOLLOWUP_RESULT,
  FOLLOWUP_STATUS,
  type FollowupChannel,
  type FollowupResult,
  followupDue,
  orderProfit,
  type PickupStatus,
  pickupForStay,
} from "@chatea/shared";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  agencyBlockFromRegistro,
  agencyDetailsFromRegistro,
  agencyFromRegistro,
  agencyName,
  agencyWhatsapp,
} from "../carriers/agency-info.js";

const { orders, orderEvents, contacts, messages } = schema;

/** Llegada a la agencia: el primer estado «en agencia» que reportó Dropi. */
const arrivedAt = sql<
  string | null
>`(select min(e.created_at) from order_events e where e.order_id = ${orders.id} and e.stage = 'en_oficina' and e.source = 'dropi')`;
/** Avisos de llegada y recordatorios que sí se enviaron. */
const sentNotice = sql`e.order_id = ${orders.id} and e.payload->>'aviso' in ('retiro', 'recordatorio') and coalesce(e.payload->>'enviado', 'true') <> 'false'`;
const noticeCount = sql<number>`(select count(*)::int from order_events e where ${sentNotice})`;
const lastNoticeAt = sql<
  string | null
>`(select max(e.created_at) from order_events e where ${sentNotice})`;
/** Gestiones registradas por el equipo en esta estadía en la agencia. */
const inStay = sql`e.order_id = ${orders.id} and e.payload ? 'seguimiento' and e.created_at >= coalesce(${arrivedAt}::timestamptz, ${orders.updatedAt}) - interval '1 minute'`;
const attemptCount = sql<number>`(select count(*)::int from order_events e where ${inStay})`;
const lastAttempt = sql<{
  at: string;
  channel: FollowupChannel;
  result: FollowupResult;
  byName: string | null;
  note: string | null;
} | null>`(select json_build_object('at', e.created_at, 'channel', e.payload->'seguimiento'->>'channel', 'result', e.payload->'seguimiento'->>'result', 'byName', e.payload->>'byName', 'note', e.payload->'seguimiento'->>'note') from order_events e where ${inStay} order by e.created_at desc limit 1)`;
/** Llamadas con IA de esta estadía en la agencia (las que se iniciaron). */
const callInStay = sql`e.order_id = ${orders.id} and e.payload ? 'llamada' and e.created_at >= coalesce(${arrivedAt}::timestamptz, ${orders.updatedAt}) - interval '1 minute'`;
const callTimes = sql<
  string[]
>`(select coalesce(json_agg(e.created_at order by e.created_at), '[]'::json) from order_events e where ${callInStay} and e.payload->'llamada'->>'estado' = 'iniciada')`;
/** Lo último de las llamadas: iniciada (aún sin resultado) o terminada con lo que pasó. */
const lastCall = sql<{
  at: string;
  estado: string;
  result: FollowupResult | null;
  alerta: string | null;
  note: string | null;
  duracion: number | null;
  error: string | null;
} | null>`(select json_build_object('at', e.created_at, 'estado', e.payload->'llamada'->>'estado', 'result', e.payload->'seguimiento'->>'result', 'alerta', e.payload->'llamada'->>'alerta', 'note', e.payload->'seguimiento'->>'note', 'duracion', (e.payload->'llamada'->>'duracion')::numeric, 'error', e.payload->'llamada'->>'error') from order_events e where ${callInStay} order by e.created_at desc limit 1)`;
/** Último mensaje del cliente en el chat del pedido. */
const lastReply = sql<{
  body: string;
  at: string;
} | null>`(select json_build_object('body', m.body, 'at', m.sent_at) from messages m where m.conversation_id = ${orders.conversationId} and m.direction = 'in' order by m.sent_at desc limit 1)`;

export interface AgencyOrder {
  id: string;
  conversationId: string | null;
  name: string;
  phone: string;
  contactPhone: string | null;
  product: string;
  total: string;
  currency: string;
  cashOnDelivery: boolean;
  trackingCode: string | null;
  agencyName: string;
  /** Ficha de la agencia (dirección, horarios, teléfono, mapa). */
  agencyInfo: string;
  /** Lo mismo por separado, para la lista. */
  agencyAddress: string;
  agencyHours: string;
  /** Teléfono(s) de la agencia según el directorio («» si no hay). */
  agencyPhone: string;
  agencyMap: string;
  /** Fecha del pedido y su número en Dropi. */
  createdAt: string;
  dropiOrderId: string | null;
  /** Ganancia sin envío ni proveedor (null si no se conocen los costos). */
  profit: number | null;
  city: string;
  /** Provincia de la agencia (o del cliente si la agencia no está en el directorio). */
  province: string;
  arrivedAt: string | null;
  days: number | null;
  /** Días que quedan antes de la devolución. */
  left: number | null;
  status: PickupStatus;
  note: string;
  promisedFor: string | null;
  /** Ya retiró: mensaje del chat con la foto del comprobante (si la mandó). */
  photoMessageId: string | null;
  /** WhatsApp de la agencia (solo celulares) para pedirle que registre el retiro. */
  agencyWhatsapp: string | null;
  notices: number;
  lastNoticeAt: string | null;
  /** Respuesta del cliente posterior al último aviso (si la hubo). */
  reply: { body: string; at: string } | null;
  /** Gestiones del equipo en esta estadía y la última (quién, por dónde y qué pasó). */
  attempts: number;
  lastAttempt: {
    at: string;
    channel: FollowupChannel;
    result: FollowupResult;
    byName: string | null;
    note: string | null;
  } | null;
  /** Llamadas con IA iniciadas en esta estadía (ISO, de la más antigua a la más reciente). */
  callTimes: string[];
  /** Última llamada: «iniciada» (esperando resultado), «terminada» o «fallida». */
  lastCall: {
    at: string;
    estado: string;
    result: FollowupResult | null;
    alerta: string | null;
    note: string | null;
    duracion: number | null;
    /** No salió (sin saldo, sin teléfono…). */
    error: string | null;
  } | null;
  /** Próxima gestión agendada (ISO). */
  nextAt: string | null;
  /** Toca gestionarlo hoy (lista «Para hoy»). */
  due: boolean;
}

/** Día (AAAA-MM-DD) de una fecha en la zona de la tienda. */
export function dayIn(d: Date | string, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(d));
}

export async function listAgencyOrders(
  tx: Tx,
  now = Date.now(),
  timeZone = "America/Guayaquil",
): Promise<AgencyOrder[]> {
  const today = dayIn(new Date(now), timeZone);
  const rows = await tx
    .select({
      o: orders,
      contactPhone: contacts.phone,
      arrivedAt,
      noticeCount,
      lastNoticeAt,
      lastReply,
      attemptCount,
      lastAttempt,
      callTimes,
      lastCall,
    })
    .from(orders)
    .leftJoin(contacts, eq(contacts.id, orders.contactId))
    .where(eq(orders.stage, "en_oficina"))
    .limit(500);

  const list = rows.map((r): AgencyOrder => {
    const { o } = r;
    const arrived = r.arrivedAt ?? o.updatedAt.toISOString();
    const { days, left } = agencyDays(arrived, now);
    const ag = agencyFromRegistro(o.customer.agencia);
    const det = agencyDetailsFromRegistro(o.customer.agencia);
    // La gestión anotada vale si es de esta estadía en la agencia.
    const pickup = pickupForStay(o.pickup, arrived);
    const reply =
      r.lastReply && (!r.lastNoticeAt || new Date(r.lastReply.at) > new Date(r.lastNoticeAt))
        ? r.lastReply
        : null;
    const status: PickupStatus =
      (pickup?.status as PickupStatus) ?? (r.noticeCount > 0 ? "avisado" : "sin_contactar");
    const nextAt = pickup?.nextAt ?? null;
    return {
      id: o.id,
      conversationId: o.conversationId,
      name: [o.customer.nombre, o.customer.apellido].filter(Boolean).join(" ") || "Sin nombre",
      phone: o.customer.telefono ?? "",
      contactPhone: r.contactPhone,
      product: o.items.map((i) => `${i.name}${i.quantity > 1 ? ` x${i.quantity}` : ""}`).join(", "),
      total: o.total,
      currency: o.currency,
      cashOnDelivery: o.rateType === "CON RECAUDO",
      trackingCode: o.trackingCode,
      agencyName: ag ? agencyName(ag) : (o.customer.agencia?.split("---")[0] ?? o.carrier ?? ""),
      agencyInfo: agencyBlockFromRegistro(o.customer.agencia),
      agencyAddress: det?.address ?? "",
      agencyHours: det?.hours ?? "",
      agencyPhone: det?.phone ?? "",
      agencyMap: det?.map ?? "",
      createdAt: o.createdAt.toISOString(),
      dropiOrderId: o.dropiOrderId,
      profit: orderProfit(o),
      city: ag?.ciudad ?? o.customer.ciudad ?? "",
      province: ag?.provincia ?? o.customer.provincia ?? "",
      arrivedAt: arrived,
      days,
      left,
      status,
      note: pickup?.note ?? "",
      promisedFor: pickup?.promisedFor ?? null,
      photoMessageId: pickup?.photoMessageId ?? null,
      agencyWhatsapp: ag ? agencyWhatsapp(ag.telefono) : null,
      notices: r.noticeCount,
      lastNoticeAt: r.lastNoticeAt,
      reply,
      attempts: r.attemptCount,
      lastAttempt: r.lastAttempt,
      callTimes: (r.callTimes ?? []).map((t) => new Date(t).toISOString()),
      lastCall: r.lastCall
        ? {
            ...r.lastCall,
            at: new Date(r.lastCall.at).toISOString(),
            duracion: r.lastCall.duracion == null ? null : Number(r.lastCall.duracion),
          }
        : null,
      nextAt,
      due: followupDue(
        {
          status,
          nextDay: nextAt ? dayIn(nextAt, timeZone) : null,
          lastAttemptDay: r.lastAttempt ? dayIn(r.lastAttempt.at, timeZone) : null,
          promisedFor: pickup?.promisedFor ?? null,
        },
        today,
      ),
    };
  });
  // El que lleva más días primero.
  return list.sort((a, b) => (b.days ?? 0) - (a.days ?? 0) || a.name.localeCompare(b.name));
}

/** Números de arriba de la vista y del resumen de Telegram. */
export function agencySummary(list: AgencyOrder[]) {
  const pending = list.filter((o) => o.status !== "no_quiere");
  // Ya retiró: no se devuelve, pero su cobro sigue pendiente hasta que Servientrega lo registre.
  const waiting = pending.filter((o) => o.status !== "retirado");
  return {
    total: list.length,
    /** Se devuelven en 2 días o menos. */
    atRisk: waiting.filter((o) => (o.left ?? AGENCY_RETURN_DAYS) <= 2).length,
    uncontacted: list.filter((o) => o.status === "sin_contactar").length,
    /** Por gestionar hoy (lista «Para hoy»). */
    dueToday: list.filter((o) => o.due).length,
    /** Ya retiraron y falta que Servientrega lo registre. */
    pickedUp: list.filter((o) => o.status === "retirado").length,
    toCollect: pending
      .filter((o) => o.cashOnDelivery)
      .reduce((s, o) => s + Number(o.total), 0)
      .toFixed(2),
    /** Ganancia de lo que falta cobrar (solo de los pedidos con costos conocidos). */
    profitToCollect: pending
      .filter((o) => o.cashOnDelivery && o.profit != null)
      .reduce((s, o) => s + (o.profit ?? 0), 0)
      .toFixed(2),
    profitMissing: pending.filter((o) => o.cashOnDelivery && o.profit == null).length,
    returnDays: AGENCY_RETURN_DAYS,
  };
}

/** Llegada a la agencia de un pedido (primer «en agencia» que reportó Dropi). */
async function arrivedAtOf(tx: Tx, orderId: string) {
  const [r] = await tx
    .select({
      at: sql<
        string | null
      >`(select min(e.created_at) from order_events e where e.order_id = ${orderId} and e.stage = 'en_oficina' and e.source = 'dropi')`,
    })
    .from(orders)
    .where(eq(orders.id, orderId));
  return r?.at ?? null;
}

export interface PickupReport {
  orderId: string;
  /** Qué avisar: «retirado» (recién lo dijo) o «foto» (mandó el comprobante); null = nada nuevo. */
  alert: "retirado" | "foto" | null;
}

/**
 * El cliente ya retiró el pedido en la agencia pero Servientrega no lo registró: se marca
 * «retirado» (se detiene el recordatorio) y, si mandó la foto del comprobante, se guarda qué
 * mensaje del chat la tiene. Lo usan la IA (desde el chat) y el asesor (botón «Ya retiró»).
 */
export async function markPickedUp(
  tx: Tx,
  where: { orderId: string } | { conversationId: string },
  opts: { source: "ia" | "humano"; by?: string | null; note?: string; withPhoto?: boolean },
  now = new Date(),
): Promise<PickupReport | null> {
  const [o] = await tx
    .select()
    .from(orders)
    .where(
      "orderId" in where
        ? eq(orders.id, where.orderId)
        : and(eq(orders.conversationId, where.conversationId), eq(orders.stage, "en_oficina")),
    )
    .orderBy(desc(orders.createdAt))
    .limit(1);
  if (!o) return null;
  const current = pickupForStay(o.pickup, await arrivedAtOf(tx, o.id));
  const already = current?.status === "retirado";

  // Foto del comprobante: la última imagen que mandó el cliente en los últimos 30 min.
  let photoMessageId = already ? (current?.photoMessageId ?? null) : null;
  let newPhoto = false;
  if (opts.withPhoto && !photoMessageId && o.conversationId) {
    const [img] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, o.conversationId),
          eq(messages.direction, "in"),
          inArray(messages.type, ["image", "document"]),
          gte(messages.sentAt, new Date(now.getTime() - 30 * 60_000)),
        ),
      )
      .orderBy(desc(messages.sentAt))
      .limit(1);
    if (img) {
      photoMessageId = img.id;
      newPhoto = true;
    }
  }
  if (already && !newPhoto && opts.note === undefined) return { orderId: o.id, alert: null };

  await tx
    .update(orders)
    .set({
      pickup: {
        status: "retirado",
        note: opts.note ?? current?.note ?? "",
        promisedFor: null,
        photoMessageId,
        by: already ? (current?.by ?? null) : (opts.by ?? null),
        at: already && current ? current.at : now.toISOString(),
      },
    })
    .where(eq(orders.id, o.id));
  await tx.insert(orderEvents).values({
    orderId: o.id,
    source: opts.source,
    stage: o.stage,
    message: !already
      ? opts.source === "ia"
        ? "El cliente dice que ya retiró el pedido en la agencia (falta que Servientrega lo registre)."
        : "Gestión de retiro: ya retiró, falta que Servientrega lo registre."
      : newPhoto
        ? "El cliente envió la foto del comprobante de retiro."
        : "Gestión de retiro actualizada.",
    payload: { gestion: "retirado", by: opts.by ?? opts.source, photoMessageId },
  });
  return { orderId: o.id, alert: !already ? "retirado" : newPhoto ? "foto" : null };
}

export interface FollowupInput {
  channel: FollowupChannel;
  result: FollowupResult;
  note: string;
  /** Día en que dice que retira (AAAA-MM-DD), con «retira» o «pide más días». */
  promisedFor?: string | null;
  /** Próxima gestión (ISO); null = sin agendar. */
  nextAt?: string | null;
}

/**
 * Registra un intento de gestión del retiro: queda en el historial del pedido con quién lo
 * hizo, y deja el estado del retiro, la nota y la próxima gestión en el pedido.
 * «Ya retiró» pasa por markPickedUp (detiene recordatorios y avisa por Telegram).
 */
export async function recordFollowup(
  tx: Tx,
  orderId: string,
  input: FollowupInput,
  by: { id: string; name: string },
  now = new Date(),
  /** Quién lo anota (la IA en las llamadas) y datos extra para el historial. */
  opts: { source?: "humano" | "ia"; extra?: Record<string, unknown> } = {},
): Promise<{ orderId: string; alert: PickupReport["alert"] } | null> {
  const [o] = await tx.select().from(orders).where(eq(orders.id, orderId));
  if (!o) return null;
  const current = pickupForStay(o.pickup, await arrivedAtOf(tx, o.id));
  const status = FOLLOWUP_STATUS[input.result] ?? (current?.status as PickupStatus | undefined);
  const promisedFor =
    status === "confirmo" ? (input.promisedFor ?? current?.promisedFor ?? null) : null;
  const what = `${FOLLOWUP_CHANNEL[input.channel]}: ${FOLLOWUP_RESULT[input.result].toLowerCase()}`;
  const message = [
    `${by.name || "Equipo"} · ${what}`,
    promisedFor ? ` (retira el ${promisedFor})` : "",
    input.note ? ` — ${input.note}` : "",
    ".",
  ].join("");
  await tx.insert(orderEvents).values({
    orderId: o.id,
    source: opts.source ?? "humano",
    stage: o.stage,
    message,
    payload: {
      ...opts.extra,
      seguimiento: { ...input, promisedFor },
      by: by.id,
      byName: by.name,
    },
  });

  let alert: PickupReport["alert"] = null;
  if (input.result === "ya_retiro") {
    const r = await markPickedUp(
      tx,
      { orderId: o.id },
      { source: opts.source ?? "humano", by: by.id, note: input.note },
      now,
    );
    alert = r?.alert ?? null;
  } else if (status) {
    await tx
      .update(orders)
      .set({
        pickup: {
          ...(current ?? {}),
          status,
          note: input.note || current?.note || "",
          promisedFor,
          nextAt: input.nextAt ?? null,
          by: by.id,
          at: now.toISOString(),
        },
      })
      .where(eq(orders.id, o.id));
  } else if (input.nextAt && current) {
    // Solo se avisó y no había estado anotado: guarda la próxima gestión sin inventar uno.
    await tx
      .update(orders)
      .set({ pickup: { ...current, nextAt: input.nextAt } })
      .where(eq(orders.id, o.id));
  }
  return { orderId: o.id, alert };
}

export interface FollowupEntry {
  at: string;
  /** humano | ia | sistema | dropi */
  source: string;
  kind: "gestion" | "aviso" | "estado";
  channel: FollowupChannel | null;
  result: FollowupResult | null;
  byName: string | null;
  message: string;
  /** Próxima gestión que se agendó en ese registro (ISO; la web la muestra en su hora). */
  nextAt: string | null;
}

/**
 * Historial de la gestión del retiro de un pedido: lo que hizo el equipo, los avisos que
 * salieron solos y lo que anotó la IA. Del más reciente al más antiguo.
 */
export async function listFollowups(tx: Tx, orderId: string, limit = 50) {
  const rows = await tx
    .select({
      at: orderEvents.createdAt,
      source: orderEvents.source,
      message: orderEvents.message,
      payload: orderEvents.payload,
    })
    .from(orderEvents)
    .where(
      and(
        eq(orderEvents.orderId, orderId),
        sql`("order_events"."payload" ? 'seguimiento' or "order_events"."payload" ? 'llamada' or "order_events"."payload" ? 'gestion' or ("order_events"."payload"->>'aviso' in ('retiro', 'recordatorio') and coalesce("order_events"."payload"->>'enviado', 'true') <> 'false') or ("order_events"."source" = 'dropi' and "order_events"."stage" = 'en_oficina'))`,
      ),
    )
    .orderBy(desc(orderEvents.createdAt))
    .limit(limit);
  return rows.map((r): FollowupEntry => {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    const seg = p.seguimiento as
      | { channel?: FollowupChannel; result?: FollowupResult; nextAt?: string | null }
      | undefined;
    return {
      at: r.at.toISOString(),
      source: r.source,
      kind: seg || p.gestion || p.llamada ? "gestion" : p.aviso ? "aviso" : "estado",
      channel: seg?.channel ?? (p.llamada ? "llamada" : null),
      result: seg?.result ?? null,
      byName: typeof p.byName === "string" ? p.byName : null,
      message: r.message,
      nextAt: seg?.nextAt ?? null,
    };
  });
}
