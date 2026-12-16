/**
 * Pedidos esperando en la agencia: lista para gestionar a quienes no retiran rápido.
 * Ordenados del que lleva más días al más reciente, con el estado de la gestión (avisado,
 * confirmó, no contesta…), el último aviso enviado y lo último que respondió el cliente.
 */
import { schema, type Tx } from "@chatea/db";
import { AGENCY_RETURN_DAYS, agencyDays, type PickupStatus, pickupForStay } from "@chatea/shared";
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
  agencyMap: string;
  /** Fecha del pedido y su número en Dropi. */
  createdAt: string;
  dropiOrderId: string | null;
  city: string;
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
}

export async function listAgencyOrders(tx: Tx, now = Date.now()): Promise<AgencyOrder[]> {
  const rows = await tx
    .select({
      o: orders,
      contactPhone: contacts.phone,
      arrivedAt,
      noticeCount,
      lastNoticeAt,
      lastReply,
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
      agencyMap: det?.map ?? "",
      createdAt: o.createdAt.toISOString(),
      dropiOrderId: o.dropiOrderId,
      city: ag?.ciudad ?? o.customer.ciudad ?? "",
      arrivedAt: arrived,
      days,
      left,
      status: (pickup?.status as PickupStatus) ?? (r.noticeCount > 0 ? "avisado" : "sin_contactar"),
      note: pickup?.note ?? "",
      promisedFor: pickup?.promisedFor ?? null,
      photoMessageId: pickup?.photoMessageId ?? null,
      agencyWhatsapp: ag ? agencyWhatsapp(ag.telefono) : null,
      notices: r.noticeCount,
      lastNoticeAt: r.lastNoticeAt,
      reply,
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
    /** Ya retiraron y falta que Servientrega lo registre. */
    pickedUp: list.filter((o) => o.status === "retirado").length,
    toCollect: pending
      .filter((o) => o.cashOnDelivery)
      .reduce((s, o) => s + Number(o.total), 0)
      .toFixed(2),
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
