/**
 * Paquetes parados en la agencia que sirven para un pedido nuevo.
 *
 * Un cliente no retira (lleva varios días en la agencia y no contesta) y llega un pedido nuevo
 * del mismo producto para esa misma agencia: en vez de enviar otro paquete, el pedido nuevo usa
 * el que ya está allí. El nuevo cliente lo retira con el mismo número de guía, así el paquete
 * no se devuelve.
 *
 * Dropi no permite cambiar el destinatario ni generar otra guía (no hay endpoint para editar
 * órdenes), así que el cambio es en Selichat:
 *  - el pedido nuevo no se sube a Dropi: toma la orden, la guía, los costos y la llegada a la
 *    agencia del pedido parado, y desde ahí sigue el flujo normal de «En agencia» (avisos,
 *    recordatorios, gestión y cobro) con el chat del cliente nuevo;
 *  - el pedido parado queda cancelado y ya no se le recuerda nada a ese cliente.
 * La agencia cobra el valor de la guía: el pedido nuevo queda con ese valor.
 */
import { schema, type Tx } from "@chatea/db";
import { LOCAL_STAGES, type OrderStage, type PickupStatus, pickupForStay } from "@chatea/shared";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { agencyFromRegistro, agencyName } from "../carriers/agency-info.js";
import { advanceLead, syncLeadFromOrder } from "../services/leads.js";

const { orders, orderEvents } = schema;
type OrderRow = typeof orders.$inferSelect;

const DAY = 86400_000;
/** Mientras el cliente dijo que retira o ya retiró, el paquete no se ofrece a otro. */
const TAKEN: PickupStatus[] = ["confirmo", "retirado"];

/** Nombre de la agencia del registro «NOMBRE---SECTOR---DIRECCIÓN» (para comparar). */
export const agencyKey = (registro: string | null | undefined) =>
  (registro ?? "").split("---")[0]?.trim().toUpperCase() ?? "";

/**
 * Lo que va en el paquete: producto, variante y cantidad de cada línea, sin precios. Con
 * `withExtras: false`, sin los adicionales de Dropi (el regalo de la oferta).
 */
export function packageKey(items: OrderRow["items"], withExtras = true): string {
  return items
    .map((i) => {
      const id = i.dropiProductId || i.productId || i.name.trim().toLowerCase();
      const variant = i.dropiVariationId || i.variant?.trim().toLowerCase() || "";
      const extras = withExtras
        ? (i.dropiExtras ?? [])
            .map((e) => `${e.dropiProductId}:${e.dropiVariationId ?? ""}x${e.quantity}`)
            .sort()
            .join("+")
        : "";
      return `${id}:${variant}x${i.dropiQuantity ?? i.quantity}${extras ? `+${extras}` : ""}`;
    })
    .sort()
    .join("|");
}

/**
 * ¿Los adicionales (regalo de la oferta) del paquete son otros que los del pedido? El paquete
 * sirve igual (mismo producto): el asesor lo ve antes de reasignar.
 */
export const extrasDiffer = (pkg: OrderRow["items"], order: OrderRow["items"]) =>
  packageKey(pkg) !== packageKey(order);

export interface ParkedPackage {
  orderId: string;
  name: string;
  trackingCode: string | null;
  agencyName: string;
  arrivedAt: string;
  days: number;
  /** Lo que cobra la agencia (valor de la guía). */
  total: string;
  cashOnDelivery: boolean;
  /** El paquete trae otros adicionales (regalo de la oferta) que los de este pedido. */
  extrasDiffer: boolean;
}

interface Parked {
  o: OrderRow;
  at: Date;
  days: number;
}

const fullName = (o: OrderRow) =>
  [o.customer.nombre, o.customer.apellido].filter(Boolean).join(" ") || "Sin nombre";

/** Llegada a la agencia (primer «en agencia» de Dropi) de cada pedido. */
async function arrivals(tx: Tx, ids: string[]) {
  if (!ids.length) return new Map<string, Date>();
  const rows = await tx
    .select({
      orderId: orderEvents.orderId,
      at: sql<string>`min(${orderEvents.createdAt})`,
    })
    .from(orderEvents)
    .where(
      and(
        inArray(orderEvents.orderId, ids),
        eq(orderEvents.stage, "en_oficina"),
        eq(orderEvents.source, "dropi"),
      ),
    )
    .groupBy(orderEvents.orderId);
  return new Map(rows.map((r) => [r.orderId, new Date(r.at)]));
}

/** Cuándo cada pedido recibió un paquete reasignado (el más reciente). */
async function reassignedAt(tx: Tx, ids: string[]) {
  if (!ids.length) return new Map<string, Date>();
  const rows = await tx
    .select({
      orderId: orderEvents.orderId,
      at: sql<string>`max(${orderEvents.createdAt})`,
    })
    .from(orderEvents)
    .where(
      and(inArray(orderEvents.orderId, ids), sql`${orderEvents.payload}->'reasignado' ? 'from'`),
    )
    .groupBy(orderEvents.orderId);
  return new Map(rows.map((r) => [r.orderId, new Date(r.at)]));
}

/**
 * Paquetes en agencia que nadie va a retirar: al menos `minDays` días y sin «retira». Un
 * paquete que ya se reasignó le da al cliente nuevo esos mismos días (contados desde la
 * reasignación) antes de ofrecerse a otro.
 */
async function parkedPackages(tx: Tx, minDays: number, now: number): Promise<Parked[]> {
  const list = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.stage, "en_oficina"), isNotNull(orders.dropiOrderId)))
    .limit(500);
  const ids = list.map((o) => o.id);
  const arrived = await arrivals(tx, ids);
  const given = await reassignedAt(tx, ids);
  return list.flatMap((o) => {
    if (!agencyKey(o.customer.agencia)) return [];
    const at = arrived.get(o.id) ?? o.updatedAt;
    const days = Math.floor((now - at.getTime()) / DAY);
    const since = given.get(o.id);
    const waited = since ? Math.floor((now - since.getTime()) / DAY) : days;
    const pickup = pickupForStay(o.pickup, at.toISOString());
    if (waited < minDays || TAKEN.includes(pickup?.status as PickupStatus)) return [];
    return [{ o, at, days }];
  });
}

const fits = (p: OrderRow, o: OrderRow) =>
  p.id !== o.id &&
  agencyKey(p.customer.agencia) === agencyKey(o.customer.agencia) &&
  packageKey(p.items, false) === packageKey(o.items, false);

const asParked = (p: Parked, o: OrderRow): ParkedPackage => {
  const ag = agencyFromRegistro(p.o.customer.agencia);
  return {
    orderId: p.o.id,
    name: fullName(p.o),
    trackingCode: p.o.trackingCode,
    agencyName: ag ? agencyName(ag) : agencyKey(p.o.customer.agencia),
    arrivedAt: p.at.toISOString(),
    days: p.days,
    total: p.o.total,
    cashOnDelivery: p.o.rateType === "CON RECAUDO",
    extrasDiffer: extrasDiffer(p.o.items, o.items),
  };
};

/** ¿El pedido todavía no está en Dropi y va a una agencia? */
const reusable = (o: OrderRow) =>
  !o.dropiOrderId &&
  LOCAL_STAGES.includes(o.stage as OrderStage) &&
  Boolean(agencyKey(o.customer.agencia));

/**
 * Paquetes parados que le sirven a este pedido (misma agencia y mismo producto), del que lleva
 * más días (el que se devuelve primero) al más reciente. Vacío si el pedido ya está en Dropi.
 */
export async function parkedPackagesFor(
  tx: Tx,
  order: OrderRow,
  minDays: number,
  now = Date.now(),
): Promise<ParkedPackage[]> {
  if (minDays <= 0 || !reusable(order)) return [];
  return (await parkedPackages(tx, minDays, now))
    .filter((p) => fits(p.o, order))
    .sort((a, b) => b.days - a.days)
    .map((p) => asParked(p, order));
}

export interface WaitingOrder {
  orderId: string;
  name: string;
  total: string;
  createdAt: string;
  /** El paquete trae otros adicionales (regalo de la oferta) que los de este pedido. */
  extrasDiffer: boolean;
}

/**
 * Para la vista «En agencia»: por cada paquete parado, los pedidos nuevos (aún sin subir) que
 * podrían usarlo.
 */
export async function waitingOrdersByPackage(
  tx: Tx,
  minDays: number,
  now = Date.now(),
): Promise<Map<string, WaitingOrder[]>> {
  const out = new Map<string, WaitingOrder[]>();
  if (minDays <= 0) return out;
  const parked = await parkedPackages(tx, minDays, now);
  if (!parked.length) return out;
  const local = (
    await tx
      .select()
      .from(orders)
      .where(inArray(orders.stage, LOCAL_STAGES))
      .orderBy(orders.createdAt)
      .limit(500)
  ).filter(reusable);
  for (const p of parked) {
    const list = local.filter((o) => fits(p.o, o));
    if (list.length)
      out.set(
        p.o.id,
        list.map((o) => ({
          orderId: o.id,
          name: fullName(o),
          total: o.total,
          createdAt: o.createdAt.toISOString(),
          extrasDiffer: extrasDiffer(p.o.items, o.items),
        })),
      );
  }
  return out;
}

/**
 * Para la columna «Por subir» y la ficha del cliente: por cada pedido aún sin subir, los
 * paquetes parados que le sirven (del que lleva más días al más reciente).
 */
export async function parkedByOrder(
  tx: Tx,
  minDays: number,
  now = Date.now(),
): Promise<Map<string, ParkedPackage[]>> {
  const out = new Map<string, ParkedPackage[]>();
  if (minDays <= 0) return out;
  const parked = (await parkedPackages(tx, minDays, now)).sort((a, b) => b.days - a.days);
  if (!parked.length) return out;
  const local = (
    await tx.select().from(orders).where(inArray(orders.stage, LOCAL_STAGES)).limit(500)
  ).filter(reusable);
  for (const o of local) {
    const list = parked.filter((p) => fits(p.o, o));
    if (list.length)
      out.set(
        o.id,
        list.map((p) => asParked(p, o)),
      );
  }
  return out;
}

export class ReassignError extends Error {}

/**
 * El pedido nuevo (`toId`, aún sin subir) usa el paquete parado del pedido `fromId`.
 * Devuelve el valor que cobra la agencia y el que tenía el pedido nuevo (si cambia, se avisa).
 */
export async function reassignPackage(
  tx: Tx,
  fromId: string,
  toId: string,
  by: { id: string; name: string },
  minDays: number,
  now = new Date(),
) {
  const [to] = await tx.select().from(orders).where(eq(orders.id, toId)).for("update");
  const [from] = await tx.select().from(orders).where(eq(orders.id, fromId)).for("update");
  if (!from || !to) throw new ReassignError("El pedido no existe.");
  if (!reusable(to))
    throw new ReassignError("El pedido nuevo ya está en Dropi o no es para retiro en agencia.");
  const ok = (await parkedPackages(tx, Math.max(minDays, 1), now.getTime())).find(
    (p) => p.o.id === from.id && fits(p.o, to),
  );
  if (!ok)
    throw new ReassignError(
      "Ese paquete ya no sirve para este pedido: es de otra agencia u otro producto, el cliente confirmó o ya retiró, o salió de la agencia.",
    );

  const guia = from.trackingCode ? `guía ${from.trackingCode}` : `orden #${from.dropiOrderId}`;
  const priceChanged = Number(to.total) !== Number(from.total);
  const otherExtras = extrasDiffer(from.items, to.items);
  const fromName = fullName(from);
  const toName = fullName(to);
  const who = by.name || "Equipo";

  // El pedido parado se cancela y suelta la orden de Dropi (la sigue el pedido nuevo).
  await tx
    .update(orders)
    .set({
      stage: "cancelado",
      dropiOrderId: null,
      notes: [from.notes, `Paquete reasignado a ${toName}.`].filter(Boolean).join(" · "),
    })
    .where(eq(orders.id, from.id));
  await tx.insert(orderEvents).values({
    orderId: from.id,
    source: "humano",
    stage: "cancelado",
    message: `${who} reasignó el paquete (${guia}, ${ok.days} días en agencia) al pedido de ${toName}. Este pedido queda cancelado y ya no se le recuerda el retiro.`,
    payload: { reasignado: { to: to.id, dropiOrderId: from.dropiOrderId }, by: by.id },
  });
  if (from.conversationId) {
    const [other] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          eq(orders.conversationId, from.conversationId),
          sql`${orders.stage} <> 'cancelado'`,
          sql`${orders.id} <> ${from.id}`,
        ),
      )
      .limit(1);
    if (!other)
      await advanceLead(tx, from.conversationId, "perdido", {
        force: true,
        lostReason: "no_retiro",
      });
  }

  // El pedido nuevo toma la orden, la guía y los costos, con el valor que cobra la agencia.
  await tx
    .update(orders)
    .set({
      stage: "en_oficina",
      dropiOrderId: from.dropiOrderId,
      dropiStatus: from.dropiStatus,
      trackingCode: from.trackingCode,
      carrier: from.carrier,
      guideUrl: from.guideUrl,
      supplierCost: from.supplierCost,
      shippingCost: from.shippingCost,
      uploadedAt: from.uploadedAt ?? now,
      total: from.total,
      rateType: from.rateType,
      // Lo que retira es lo del paquete (con su regalo), no lo que tenía el pedido nuevo.
      items: from.items,
      customer: { ...to.customer, agencia: from.customer.agencia },
      uploadError: null,
      pickup: null,
    })
    .where(eq(orders.id, to.id));
  // La llegada a la agencia es la del paquete: el plazo de devolución no se reinicia.
  await tx.insert(orderEvents).values({
    orderId: to.id,
    source: "dropi",
    rawStatus: from.dropiStatus,
    stage: "en_oficina",
    message: `En agencia desde la llegada del paquete del pedido de ${fromName} (${guia}).`,
    payload: { heredado: from.id },
    createdAt: ok.at,
  });
  await tx.insert(orderEvents).values({
    orderId: to.id,
    source: "humano",
    stage: "en_oficina",
    message: [
      `${who} usó para este pedido el paquete que estaba en la agencia (${guia}, era de ${fromName}): no se envió otro paquete.`,
      priceChanged
        ? ` La agencia cobra $${Number(from.total).toFixed(2)} (valor de la guía); el pedido era de $${Number(to.total).toFixed(2)}.`
        : "",
      otherExtras
        ? " El paquete trae los productos adicionales (regalo) del otro pedido, no los de este: el pedido queda con lo que hay en el paquete."
        : "",
    ].join(""),
    payload: {
      reasignado: { from: from.id, dropiOrderId: from.dropiOrderId },
      totalAnterior: to.total,
      ...(otherExtras ? { itemsAnteriores: to.items } : {}),
      by: by.id,
    },
  });
  if (to.conversationId) await syncLeadFromOrder(tx, to.conversationId, "en_oficina");

  return {
    orderId: to.id,
    fromOrderId: from.id,
    trackingCode: from.trackingCode,
    total: from.total,
    previousTotal: to.total,
    priceChanged,
    extrasDiffer: otherExtras,
  };
}
