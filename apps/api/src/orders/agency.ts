/**
 * Pedidos esperando en la agencia: lista para gestionar a quienes no retiran rápido.
 * Ordenados del que lleva más días al más reciente, con el estado de la gestión (avisado,
 * confirmó, no contesta…), el último aviso enviado y lo último que respondió el cliente.
 */
import { schema, type Tx } from "@chatea/db";
import { AGENCY_RETURN_DAYS, agencyDays, type PickupStatus } from "@chatea/shared";
import { eq, sql } from "drizzle-orm";
import {
  agencyBlockFromRegistro,
  agencyFromRegistro,
  agencyName,
} from "../carriers/agency-info.js";

const { orders, contacts } = schema;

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
  city: string;
  arrivedAt: string | null;
  days: number | null;
  /** Días que quedan antes de la devolución. */
  left: number | null;
  status: PickupStatus;
  note: string;
  promisedFor: string | null;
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
    // La gestión anotada vale si es de esta estadía en la agencia.
    const pickup =
      o.pickup && new Date(o.pickup.at).getTime() >= new Date(arrived).getTime() - 60_000
        ? o.pickup
        : null;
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
      city: ag?.ciudad ?? o.customer.ciudad ?? "",
      arrivedAt: arrived,
      days,
      left,
      status: (pickup?.status as PickupStatus) ?? (r.noticeCount > 0 ? "avisado" : "sin_contactar"),
      note: pickup?.note ?? "",
      promisedFor: pickup?.promisedFor ?? null,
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
  return {
    total: list.length,
    /** Se devuelven en 2 días o menos. */
    atRisk: pending.filter((o) => (o.left ?? AGENCY_RETURN_DAYS) <= 2).length,
    uncontacted: list.filter((o) => o.status === "sin_contactar").length,
    toCollect: pending
      .filter((o) => o.cashOnDelivery)
      .reduce((s, o) => s + Number(o.total), 0)
      .toFixed(2),
    returnDays: AGENCY_RETURN_DAYS,
  };
}
