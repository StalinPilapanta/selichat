/**
 * Pedido ↔ conversación de WhatsApp.
 *
 * Un pedido ligado a la conversación del cliente es el que recibe los avisos por WhatsApp, mueve
 * el lead y aparece en la bandeja. Los pedidos que se crean fuera del chat (menú «Nuevo pedido»,
 * tienda web) se ligan por el teléfono: a la conversación más reciente del contacto, siempre que
 * esa conversación no tenga ya otro pedido vivo (una conversación = un pedido abierto).
 */
import { schema, type Tx } from "@chatea/db";
import type { OrderStage } from "@chatea/shared";
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { advanceLead, leadStageForOrder } from "../services/leads.js";
import { CHANNEL_ARCHIVED } from "../whatsapp/archived.js";
import { ORDER_OPEN } from "./service.js";

const { orders, conversations, channels } = schema;

/** ¿La conversación ya tiene un pedido vivo (distinto de `exceptOrderId`)? */
export async function hasOpenOrder(tx: Tx, conversationId: string, exceptOrderId?: string) {
  const [open] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.conversationId, conversationId),
        inArray(orders.stage, ORDER_OPEN),
        exceptOrderId ? ne(orders.id, exceptOrderId) : undefined,
      ),
    )
    .limit(1);
  return Boolean(open);
}

/** Conversación más reciente del contacto (la que tuvo el último mensaje). */
export async function latestConversation(tx: Tx, contactId: string) {
  const [conv] = await tx
    .select({ id: conversations.id, contactId: conversations.contactId })
    .from(conversations)
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    // Un número archivado ya no envía: su chat queda de historial y se abre otro en el activo.
    .where(and(eq(conversations.contactId, contactId), ne(channels.status, CHANNEL_ARCHIVED)))
    .orderBy(sql`${conversations.lastMessageAt} desc nulls last`, desc(conversations.createdAt))
    .limit(1);
  return conv ?? null;
}

/**
 * Liga el pedido a la conversación: el lead sigue la etapa del pedido (ganado, en agencia,
 * cerrado…) y la IA atiende como posventa (no vuelve a pedir datos ni a crear el pedido).
 */
export async function linkOrder(
  tx: Tx,
  conversationId: string,
  order: { id: string; stage: string },
  contactId?: string,
) {
  await tx
    .update(orders)
    .set({ conversationId, ...(contactId ? { contactId } : {}) })
    .where(eq(orders.id, order.id));
  const lead = leadStageForOrder(order.stage as OrderStage);
  if (lead)
    await advanceLead(tx, conversationId, lead.stage, { force: true, lostReason: lead.lostReason });
  if (order.stage !== "cancelado")
    await tx
      .update(conversations)
      .set({
        checkoutState: sql`coalesce(${conversations.checkoutState}, '{}'::jsonb) || '{"etapa":"confirmado"}'::jsonb`,
      })
      .where(eq(conversations.id, conversationId));
}

/**
 * Liga el pedido a la conversación más reciente del contacto si esa conversación no tiene otro
 * pedido vivo. Devuelve la conversación ligada o null.
 */
export async function attachToLatestConversation(
  tx: Tx,
  contactId: string,
  order: { id: string; stage: string },
) {
  const conv = await latestConversation(tx, contactId);
  if (!conv || (await hasOpenOrder(tx, conv.id, order.id))) return null;
  await linkOrder(tx, conv.id, order);
  return conv.id;
}

export type LinkResult =
  | { ok: true; conversationId: string; stage: string }
  | { ok: false; code: 404 | 409; error: string; message: string };

/**
 * Vincular a mano (botón del pedido): a la conversación indicada o, sin ella, a la más reciente
 * del teléfono del pedido.
 */
export async function linkOrderToConversation(
  tx: Tx,
  orderId: string,
  conversationId?: string,
): Promise<LinkResult> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
  if (!order) return { ok: false, code: 404, error: "no_existe", message: "El pedido no existe." };
  if (order.conversationId)
    return {
      ok: false,
      code: 409,
      error: "ya_vinculado",
      message: "El pedido ya está vinculado a una conversación.",
    };
  let conv: { id: string; contactId: string } | null = null;
  if (conversationId) {
    const [c] = await tx
      .select({ id: conversations.id, contactId: conversations.contactId })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    conv = c ?? null;
    if (!conv)
      return {
        ok: false,
        code: 404,
        error: "no_existe",
        message: "La conversación no existe.",
      };
  } else if (order.contactId) {
    conv = await latestConversation(tx, order.contactId);
  }
  if (!conv)
    return {
      ok: false,
      code: 404,
      error: "sin_conversacion",
      message: "No hay una conversación de WhatsApp con este teléfono.",
    };
  if (await hasOpenOrder(tx, conv.id, order.id))
    return {
      ok: false,
      code: 409,
      error: "pedido_abierto",
      message:
        "Esa conversación ya tiene otro pedido abierto. Si lo cancelaste en Dropi, espera a que Selichat lo muestre cancelado e inténtalo de nuevo.",
    };
  await linkOrder(tx, conv.id, order, conv.contactId);
  return { ok: true, conversationId: conv.id, stage: order.stage };
}

/**
 * Conversación por la que se avisa de un pedido sin conversación: la liga si se puede; si la
 * conversación del contacto tiene otro pedido vivo, se usa igual (sin ligar). Si el contacto
 * nunca escribió y `create` es true, se abre una conversación en el primer número de WhatsApp
 * activo (el aviso saldrá por plantilla). Devuelve null si no hay por dónde escribirle.
 */
export async function conversationForNotice(
  tx: Tx,
  order: { id: string; stage: string; contactId: string | null },
  create: boolean,
) {
  if (!order.contactId) return null;
  const conv = await latestConversation(tx, order.contactId);
  if (conv) {
    if (!(await hasOpenOrder(tx, conv.id, order.id))) await linkOrder(tx, conv.id, order);
    return conv.id;
  }
  if (!create) return null;
  const [ch] = await tx
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.kind, "whatsapp"), ne(channels.status, CHANNEL_ARCHIVED)))
    .orderBy(sql`(${channels.status} = 'activo') desc`, asc(channels.createdAt))
    .limit(1);
  if (!ch) return null;
  const [created] = await tx
    .insert(conversations)
    .values({ contactId: order.contactId, channelId: ch.id })
    .onConflictDoUpdate({
      target: [conversations.tenantId, conversations.contactId, conversations.channelId],
      set: { updatedAt: new Date() },
    })
    .returning({ id: conversations.id });
  if (!created) return null;
  await linkOrder(tx, created.id, order);
  return created.id;
}

/** Pedido reciente sin conversación de este contacto (para ligarlo cuando escribe). */
export async function pendingOrderOf(tx: Tx, contactId: string, since: Date) {
  const [pending] = await tx
    .select({ id: orders.id, stage: orders.stage })
    .from(orders)
    .where(
      and(
        eq(orders.contactId, contactId),
        isNull(orders.conversationId),
        inArray(orders.stage, ORDER_OPEN),
        gt(orders.createdAt, since),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return pending ?? null;
}
