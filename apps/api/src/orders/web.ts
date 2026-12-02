/**
 * Pedidos que llegan de la tienda web de la tienda (formulario contra entrega).
 * La tienda ya conoce el ID de Dropi del combo y el total: se guardan tal cual, se ligan al
 * contacto por su celular y, cuando el cliente escribe por WhatsApp, a su conversación. Así
 * la IA lo ve como pedido ya confirmado y no lo vuelve a crear.
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import { DROPI_COUNTRIES, nationalPhone } from "@chatea/shared";
import { and, desc, eq, gt, inArray, isNull, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { advanceLead } from "../services/leads.js";
import { countryOf, ORDER_OPEN, OrderError } from "./service.js";

const { orders, orderEvents, contacts, conversations, tenantSettings, products, productOffers } =
  schema;

export const webOrderSchema = z.object({
  /** Código del pedido en la tienda (p. ej. NV-1005): evita duplicados si la tienda reintenta. */
  codigo: z.string().trim().min(1).max(40),
  producto: z.string().trim().min(1).max(120),
  frascos: z.number().int().min(1).max(50),
  dropiProductId: z
    .string()
    .trim()
    .regex(/^\d{1,12}$/),
  /** Total a cobrar al recibir, con envío incluido. */
  total: z.number().positive().max(100000),
  envio: z.number().min(0).max(1000).default(0),
  regalo: z.boolean().default(false),
  entrega: z.enum(["agencia", "domicilio"]),
  nombre: z.string().trim().min(1).max(60),
  apellido: z.string().trim().max(60).default(""),
  celular: z.string().trim().min(6).max(20),
  provincia: z.string().trim().min(1).max(60),
  ciudad: z.string().trim().min(1).max(60),
  /** Agencia en formato de guía: NOMBRE---SECTOR---DIRECCIÓN. */
  agencia: z.string().trim().max(300).nullable().optional(),
  direccion: z.string().trim().max(300).default(""),
  referencia: z.string().trim().max(300).default(""),
  notas: z.string().trim().max(300).default(""),
});
export type WebOrderInput = z.infer<typeof webOrderSchema>;

/** Nota con la que se reconoce el pedido de la tienda (y se evita duplicarlo). */
const tag = (codigo: string) => `Pedido web ${codigo}`;

/** Ventana para ligar el pedido a la conversación cuando el cliente escribe. */
const ATTACH_WINDOW_MS = 3 * 24 * 3600 * 1000;

export async function createWebOrder(db: Database, tenantId: string, input: WebOrderInput) {
  return withTenant(db, tenantId, async (tx) => {
    const [dup] = await tx
      .select()
      .from(orders)
      .where(like(orders.notes, `${tag(input.codigo)}%`))
      .limit(1);
    if (dup) return { order: dup, created: false };

    const [settings] = await tx.select().from(tenantSettings);
    const country = countryOf(settings);
    const national = nationalPhone(input.celular, country);
    if (national.length < 6) throw new OrderError("El celular no parece válido.");

    // Producto del catálogo con ese ID de Dropi (en una oferta o en el producto): solo para
    // mostrarlo en el panel; el pedido se sube con el ID y el total que manda la tienda.
    const [match] = await tx
      .select({ id: products.id, currency: products.currency })
      .from(products)
      .leftJoin(productOffers, eq(productOffers.productId, products.id))
      .where(
        or(
          eq(productOffers.dropiProductId, input.dropiProductId),
          eq(products.dropiProductId, input.dropiProductId),
        ),
      )
      .limit(1);

    const name = [input.nombre, input.apellido].join(" ").trim();
    const [contact] = await tx
      .insert(contacts)
      .values({
        phone: DROPI_COUNTRIES[country].dial + national,
        name,
        city: input.ciudad,
      })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.phone],
        set: { name: sql`coalesce(${contacts.name}, excluded.name)`, updatedAt: new Date() },
      })
      .returning({ id: contacts.id });
    if (!contact) throw new OrderError("No se pudo guardar el contacto.");

    const agencia = input.entrega === "agencia" ? input.agencia?.trim() || "" : "";
    const label = `${input.frascos} ${input.frascos === 1 ? "frasco" : "frascos"} - ${input.producto}${input.regalo ? " + obsequio" : ""}`;
    const total = input.total.toFixed(2);
    const [order] = await tx
      .insert(orders)
      .values({
        contactId: contact.id,
        productId: match?.id ?? null,
        source: "web",
        customer: {
          nombre: input.nombre,
          apellido: input.apellido,
          telefono: national,
          provincia: input.provincia,
          ciudad: input.ciudad,
          direccion: agencia || input.direccion,
          referencia: input.referencia,
          ...(agencia ? { agencia } : {}),
        },
        items: [
          {
            productId: match?.id ?? null,
            name: label,
            quantity: 1,
            unitPrice: total,
            dropiProductId: input.dropiProductId,
            dropiVariationId: null,
            dropiQuantity: 1,
            dropiPrice: total,
          },
        ],
        total,
        currency: match?.currency || settings?.currency || "USD",
        carrier: agencia ? "SERVIENTREGA" : null,
        notes: [
          tag(input.codigo),
          agencia && `RETIRO EN AGENCIA: ${agencia.split("---")[0]}`,
          input.envio > 0 && `Envío $${input.envio.toFixed(2)} incluido`,
          input.notas,
        ]
          .filter(Boolean)
          .join(" · "),
      })
      .returning();
    if (!order) throw new OrderError("No se pudo crear el pedido.");
    await tx.insert(orderEvents).values({
      orderId: order.id,
      source: "sistema",
      stage: order.stage,
      message: `Pedido recibido de la tienda web (${input.codigo}).`,
    });
    // Si el cliente ya escribió antes, el pedido queda en su conversación desde ya.
    const conversationId = await attachToLatestConversation(tx, contact.id, order.id);
    return { order: { ...order, conversationId }, created: true };
  });
}

/** Conversación más reciente del contacto sin pedido vivo: ahí se liga el pedido. */
async function attachToLatestConversation(tx: Tx, contactId: string, orderId: string) {
  const [conv] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.contactId, contactId))
    .orderBy(desc(conversations.lastMessageAt))
    .limit(1);
  if (!conv || (await hasOpenOrder(tx, conv.id))) return null;
  await link(tx, conv.id, orderId);
  return conv.id;
}

async function hasOpenOrder(tx: Tx, conversationId: string) {
  const [open] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.conversationId, conversationId), inArray(orders.stage, ORDER_OPEN)))
    .limit(1);
  return Boolean(open);
}

async function link(tx: Tx, conversationId: string, orderId: string) {
  await tx.update(orders).set({ conversationId }).where(eq(orders.id, orderId));
  await advanceLead(tx, conversationId, "ganado", { force: true });
  // Venta cerrada: la IA atiende como posventa y no vuelve a pedir datos.
  await tx
    .update(conversations)
    .set({
      checkoutState: sql`coalesce(${conversations.checkoutState}, '{}'::jsonb) || '{"etapa":"confirmado"}'::jsonb`,
    })
    .where(eq(conversations.id, conversationId));
}

/**
 * El cliente escribió: si tiene un pedido web reciente aún sin conversación, se liga a esta
 * (dentro de la transacción del webhook de WhatsApp). Devuelve true si ligó alguno.
 */
export async function attachWebOrder(tx: Tx, conversationId: string, contactId: string) {
  const [pending] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.contactId, contactId),
        isNull(orders.conversationId),
        eq(orders.source, "web"),
        inArray(orders.stage, ORDER_OPEN),
        gt(orders.createdAt, new Date(Date.now() - ATTACH_WINDOW_MS)),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(1);
  if (!pending || (await hasOpenOrder(tx, conversationId))) return false;
  await link(tx, conversationId, pending.id);
  return true;
}
