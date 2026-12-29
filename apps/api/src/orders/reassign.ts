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
 *
 * Si el paquete está en otra agencia de la misma provincia, se puede usar con un traslado: el
 * asesor le pide a Servientrega (chat o llamada) que lo mueva a la agencia del cliente nuevo.
 * Mientras tanto el pedido nuevo queda «En tránsito» (Dropi sigue viendo la agencia de origen)
 * y, cuando el asesor marca que llegó, pasa a «En agencia» con su aviso y sus recordatorios. Si
 * Servientrega no lo traslada, se deshace: el paquete vuelve al pedido anterior.
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import { LOCAL_STAGES, type OrderStage, pickupForStay } from "@chatea/shared";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { norm } from "../carriers/agencias-geo.js";
import {
  agencyFromRegistro,
  agencyName,
  agencyWhatsapp,
  prettyPhone,
} from "../carriers/agency-info.js";
import { agencyOfMove, fetchTracking } from "../carriers/servientrega-tracking.js";
import { advanceLead, syncLeadFromOrder } from "../services/leads.js";

const { orders, orderEvents } = schema;
type OrderRow = typeof orders.$inferSelect;
type OrderTransfer = NonNullable<OrderRow["transfer"]>;

const DAY = 86400_000;
/** Día en Ecuador (UTC−5), AAAA-MM-DD. */
const ecDay = (t: number) => new Date(t - 5 * 3600_000).toISOString().slice(0, 10);

/**
 * ¿El paquete sigue apartado para su cliente? Si ya lo retiró, sí. Si dijo que lo retira, solo
 * hasta el día que prometió (o el día que lo dijo): pasado ese día sin retirarlo, la promesa se
 * venció y el paquete se puede ofrecer a otro.
 */
export function pickupHolds(
  pickup: { status: string; promisedFor?: string | null; at: string } | null,
  now: number,
): boolean {
  if (pickup?.status === "retirado") return true;
  if (pickup?.status !== "confirmo") return false;
  const day = pickup.promisedFor || ecDay(new Date(pickup.at).getTime());
  return day >= ecDay(now);
}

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
  /** Está en otra agencia de la misma provincia: hay que pedir a Servientrega el traslado. */
  transfer: boolean;
  province: string;
}

interface Parked {
  o: OrderRow;
  at: Date;
  days: number;
}

/** «Servientrega Ambato Castillo» a partir del registro guardado en el pedido. */
const agencyLabel = (registro: string | null | undefined) => {
  const ag = agencyFromRegistro(registro);
  return ag ? agencyName(ag) : agencyKey(registro);
};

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
    if (waited < minDays || pickupHolds(pickup, now)) return [];
    return [{ o, at, days }];
  });
}

/** Provincia de la agencia del pedido (del directorio; si no está, la que dio el cliente). */
export const provinceOf = (o: Pick<OrderRow, "customer">) =>
  norm(agencyFromRegistro(o.customer.agencia)?.provincia || o.customer.provincia || "");

/**
 * ¿El paquete parado `p` le sirve al pedido `o`? Mismo producto y la misma agencia («same») u
 * otra agencia de la misma provincia, con traslado («transfer»).
 */
export function fitKind(p: OrderRow, o: OrderRow): "same" | "transfer" | null {
  if (p.id === o.id || packageKey(p.items, false) !== packageKey(o.items, false)) return null;
  if (agencyKey(p.customer.agencia) === agencyKey(o.customer.agencia)) return "same";
  const prov = provinceOf(p);
  return prov && prov === provinceOf(o) ? "transfer" : null;
}
const fits = (p: OrderRow, o: OrderRow) => fitKind(p, o) !== null;
/** Primero los de la misma agencia; luego el que lleva más días (el que se devuelve antes). */
const byPreference = (a: ParkedPackage, b: ParkedPackage) =>
  Number(a.transfer) - Number(b.transfer) || b.days - a.days;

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
    transfer: fitKind(p.o, o) === "transfer",
    province: ag?.provincia ?? p.o.customer.provincia ?? "",
  };
};

/** ¿El pedido todavía no está en Dropi y va a una agencia? */
const reusable = (o: OrderRow) =>
  !o.dropiOrderId &&
  LOCAL_STAGES.includes(o.stage as OrderStage) &&
  Boolean(agencyKey(o.customer.agencia));

/**
 * Paquetes parados que le sirven a este pedido (mismo producto, en su agencia o en otra de la
 * provincia con traslado): primero los de su agencia y, entre ellos, el que lleva más días.
 * Vacío si el pedido ya está en Dropi.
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
    .map((p) => asParked(p, order))
    .sort(byPreference);
}

export interface WaitingOrder {
  orderId: string;
  name: string;
  total: string;
  createdAt: string;
  /** El paquete trae otros adicionales (regalo de la oferta) que los de este pedido. */
  extrasDiffer: boolean;
  /** El pedido es para otra agencia de la provincia: hay que trasladar el paquete. */
  transfer: boolean;
  /** Agencia del pedido nuevo (a donde iría el paquete). */
  agencyName: string;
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
          transfer: fitKind(p.o, o) === "transfer",
          agencyName: agencyLabel(o.customer.agencia),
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
  const parked = await parkedPackages(tx, minDays, now);
  if (!parked.length) return out;
  const local = (
    await tx.select().from(orders).where(inArray(orders.stage, LOCAL_STAGES)).limit(500)
  ).filter(reusable);
  for (const o of local) {
    const list = parked.filter((p) => fits(p.o, o));
    if (list.length) out.set(o.id, list.map((p) => asParked(p, o)).sort(byPreference));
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
  if (fitKind(from, to) === "transfer")
    return startTransfer(tx, { from, to, days: ok.days, by, now, priceChanged, otherExtras });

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
    transfer: false,
  };
}

/** Lo que se guarda para deshacer un traslado (cómo estaban los dos pedidos). */
const undoTo = (o: OrderRow) => ({
  stage: o.stage,
  total: o.total,
  rateType: o.rateType,
  items: o.items,
  customer: o.customer,
  uploadError: o.uploadError,
});
const undoFrom = (o: OrderRow) => ({
  stage: o.stage,
  notes: o.notes,
  dropiOrderId: o.dropiOrderId,
  pickup: o.pickup,
});

/**
 * El paquete está en otra agencia de la provincia: el pedido nuevo lo toma (guía, orden y
 * costos) y queda «En tránsito» hasta que el asesor marque que llegó a su agencia; el pedido
 * parado se cancela como en una reasignación normal.
 */
async function startTransfer(
  tx: Tx,
  a: {
    from: OrderRow;
    to: OrderRow;
    days: number;
    by: { id: string; name: string };
    now: Date;
    priceChanged: boolean;
    otherExtras: boolean;
  },
) {
  const { from, to, by, now } = a;
  const who = by.name || "Equipo";
  const guia = from.trackingCode ? `guía ${from.trackingCode}` : `orden #${from.dropiOrderId}`;
  const origin = agencyLabel(from.customer.agencia);
  const target = agencyLabel(to.customer.agencia);
  const transfer: OrderTransfer = {
    status: "solicitado",
    fromOrderId: from.id,
    fromAgency: from.customer.agencia ?? "",
    toAgency: to.customer.agencia ?? "",
    requestedAt: now.toISOString(),
    by: by.id,
    undo: { to: undoTo(to), from: undoFrom(from) },
  };

  await tx
    .update(orders)
    .set({
      stage: "cancelado",
      dropiOrderId: null,
      notes: [from.notes, `Paquete trasladado a ${target} para ${fullName(to)}.`]
        .filter(Boolean)
        .join(" · "),
    })
    .where(eq(orders.id, from.id));
  await tx.insert(orderEvents).values({
    orderId: from.id,
    source: "humano",
    stage: "cancelado",
    message: `${who} dio el paquete (${guia}, ${a.days} días en ${origin}) al pedido de ${fullName(to)}: se traslada a ${target}. Este pedido queda cancelado y ya no se le recuerda el retiro.`,
    payload: {
      reasignado: { to: to.id, dropiOrderId: from.dropiOrderId, traslado: true },
      by: by.id,
    },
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

  // El pedido nuevo sigue el paquete; su agencia es la de destino del traslado.
  await tx
    .update(orders)
    .set({
      stage: "en_transito",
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
      items: from.items,
      uploadError: null,
      pickup: null,
      transfer,
    })
    .where(eq(orders.id, to.id));
  await tx.insert(orderEvents).values({
    orderId: to.id,
    source: "humano",
    stage: "en_transito",
    message: [
      `${who} usó para este pedido el paquete que estaba en ${origin} (${guia}, era de ${fullName(from)}). Falta pedir a Servientrega el traslado a ${target}; cuando llegue, márcalo en «En agencia» → Traslados.`,
      a.priceChanged
        ? ` La agencia cobra $${Number(from.total).toFixed(2)} (valor de la guía); el pedido era de $${Number(to.total).toFixed(2)}.`
        : "",
      a.otherExtras
        ? " El paquete trae los productos adicionales (regalo) del otro pedido, no los de este."
        : "",
    ].join(""),
    payload: {
      reasignado: { from: from.id, dropiOrderId: from.dropiOrderId, traslado: true },
      totalAnterior: to.total,
      by: by.id,
    },
  });
  if (to.conversationId) await syncLeadFromOrder(tx, to.conversationId, "en_transito");

  return {
    orderId: to.id,
    fromOrderId: from.id,
    trackingCode: from.trackingCode,
    total: from.total,
    previousTotal: to.total,
    priceChanged: a.priceChanged,
    extrasDiffer: a.otherExtras,
    transfer: true,
  };
}

export interface TransferRequest {
  orderId: string;
  name: string;
  phone: string;
  trackingCode: string | null;
  fromAgency: string;
  toAgency: string;
  province: string;
  requestedAt: string;
  /** Mensaje listo para el chat de Servientrega o la agencia. */
  message: string;
  /** Agencia de origen: su teléfono y, si es celular, su WhatsApp (593…). */
  originPhone: string;
  originWhatsapp: string | null;
  /** Último movimiento en el rastreo de Servientrega (si ya se consultó). */
  lastMove: { text: string; at: string } | null;
  checkedAt: string | null;
}

/** El texto que se le manda a Servientrega para pedir el traslado. */
export function transferMessage(o: Pick<OrderRow, "customer" | "trackingCode" | "transfer">) {
  const t = o.transfer;
  const dest = agencyFromRegistro(t?.toAgency);
  const destText = dest
    ? `${agencyName(dest)} (${[dest.direccion, dest.ciudad].filter(Boolean).join(", ")})`
    : agencyLabel(t?.toAgency);
  const name = [o.customer.nombre, o.customer.apellido].filter(Boolean).join(" ");
  return [
    "Hola, buen día 👋",
    `Les escribo para solicitar el traslado de la guía ${o.trackingCode ?? "(sin guía)"}, que está en ${agencyLabel(t?.fromAgency)}, hacia la agencia ${destText}.`,
    `El paquete lo retira ${name}${o.customer.telefono ? `, celular ${o.customer.telefono}` : ""}. Si es posible, por favor actualicen el destinatario a su nombre.`,
    "¿Me confirman cuando esté disponible en la nueva agencia? Muchas gracias.",
  ].join("\n\n");
}

/** Traslados pedidos que todavía no llegan a la agencia nueva. */
export async function pendingTransfers(tx: Tx): Promise<TransferRequest[]> {
  const list = await tx
    .select()
    .from(orders)
    .where(sql`${orders.transfer}->>'status' = 'solicitado'`)
    .orderBy(orders.updatedAt)
    .limit(200);
  return list.map((o) => {
    const t = o.transfer as OrderTransfer;
    const origin = agencyFromRegistro(t.fromAgency);
    return {
      orderId: o.id,
      name: fullName(o),
      phone: o.customer.telefono,
      trackingCode: o.trackingCode,
      fromAgency: agencyLabel(t.fromAgency),
      toAgency: agencyLabel(t.toAgency),
      province: origin?.provincia ?? o.customer.provincia ?? "",
      requestedAt: t.requestedAt,
      message: transferMessage(o),
      originPhone: prettyPhone(origin?.telefono),
      originWhatsapp: agencyWhatsapp(origin?.telefono),
      lastMove: t.lastMove ?? null,
      checkedAt: t.checkedAt ?? null,
    };
  });
}

async function transferOrder(tx: Tx, orderId: string) {
  const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
  const t = o?.transfer;
  if (!o || t?.status !== "solicitado")
    throw new ReassignError("Este pedido no tiene un traslado pendiente.");
  return { o, t };
}

/**
 * Servientrega confirmó que el paquete ya está en la agencia nueva: el pedido pasa a «En
 * agencia» desde ahora (los días para retirar cuentan desde la llegada) y empiezan el aviso,
 * los recordatorios y las llamadas.
 */
export async function transferArrived(
  tx: Tx,
  orderId: string,
  by: { id: string | null; name: string },
  now = new Date(),
) {
  const { o, t } = await transferOrder(tx, orderId);
  if (o.stage !== "en_transito")
    throw new ReassignError("El pedido cambió de estado en Dropi: revisa su historial.");
  await tx
    .update(orders)
    .set({ stage: "en_oficina", transfer: { ...t, status: "llego", arrivedAt: now.toISOString() } })
    .where(eq(orders.id, o.id));
  // Llegada a la agencia: con esta fecha cuentan los días, los recordatorios y las llamadas.
  await tx.insert(orderEvents).values({
    orderId: o.id,
    source: "dropi",
    stage: "en_oficina",
    message: `Llegó a ${agencyLabel(t.toAgency)} (traslado desde ${agencyLabel(t.fromAgency)}).`,
    payload: { traslado: "llego" },
    createdAt: now,
  });
  await tx.insert(orderEvents).values({
    orderId: o.id,
    stage: "en_oficina",
    message: by.id
      ? `${by.name || "Equipo"} marcó que el paquete ya está en ${agencyLabel(t.toAgency)}.`
      : `El rastreo de Servientrega muestra que el paquete ya está en ${agencyLabel(t.toAgency)}.`,
    payload: { traslado: "llego", by: by.id },
    ...(by.id ? { source: "humano" as const } : { source: "sistema" as const }),
  });
  if (o.conversationId) await syncLeadFromOrder(tx, o.conversationId, "en_oficina");
  return { orderId: o.id };
}

/**
 * Servientrega no hizo el traslado: se deshace. El paquete vuelve al pedido anterior (en su
 * agencia, como estaba) y el pedido nuevo queda en «Revisar» para subirlo a Dropi.
 */
export async function cancelTransfer(tx: Tx, orderId: string, by: { id: string; name: string }) {
  const { o, t } = await transferOrder(tx, orderId);
  if (o.stage !== "en_transito")
    throw new ReassignError("El pedido cambió de estado en Dropi: ya no se puede deshacer.");
  const [from] = await tx.select().from(orders).where(eq(orders.id, t.fromOrderId)).for("update");
  const who = by.name || "Equipo";
  const before = t.undo.to as Partial<OrderRow>;
  await tx
    .update(orders)
    .set({
      stage: "revision",
      dropiOrderId: null,
      dropiStatus: null,
      trackingCode: null,
      carrier: null,
      guideUrl: null,
      supplierCost: null,
      shippingCost: null,
      uploadedAt: null,
      total: before.total ?? o.total,
      rateType: before.rateType ?? o.rateType,
      items: before.items ?? o.items,
      customer: before.customer ?? o.customer,
      uploadError: "Servientrega no trasladó el paquete: súbelo a Dropi para enviarle uno nuevo.",
      transfer: null,
    })
    .where(eq(orders.id, o.id));
  await tx.insert(orderEvents).values({
    orderId: o.id,
    source: "humano",
    stage: "revision",
    message: `${who} deshizo el traslado (Servientrega no lo hizo): el paquete vuelve al pedido anterior. Este pedido queda por subir a Dropi.`,
    payload: { traslado: "deshecho", by: by.id },
  });
  if (o.conversationId) await syncLeadFromOrder(tx, o.conversationId, "revision");
  if (from) {
    const prev = t.undo.from as Partial<OrderRow>;
    await tx
      .update(orders)
      .set({
        stage: prev.stage ?? "en_oficina",
        dropiOrderId: prev.dropiOrderId ?? o.dropiOrderId,
        notes: prev.notes ?? from.notes,
        pickup: prev.pickup ?? null,
      })
      .where(eq(orders.id, from.id));
    await tx.insert(orderEvents).values({
      orderId: from.id,
      source: "humano",
      stage: prev.stage ?? "en_oficina",
      message: `${who} deshizo el traslado: el paquete vuelve a este pedido.`,
      payload: { traslado: "deshecho", by: by.id },
    });
    if (from.conversationId)
      await syncLeadFromOrder(tx, from.conversationId, (prev.stage as OrderStage) ?? "en_oficina");
  }
  return { orderId: o.id, fromOrderId: t.fromOrderId };
}

/** Cada cuánto se vuelve a consultar el rastreo de una misma guía. */
const TRACK_EVERY_MS = 2 * 3600_000;

/**
 * Traslados pendientes: consulta el rastreo de Servientrega de cada guía (como mucho cada 2 h)
 * y guarda el último movimiento. Si muestra «Ingresando en Agencia …» a la agencia de destino
 * después de pedir el traslado, lo da por llegado y avisa al cliente (`onArrived`).
 */
export async function checkTransfers(deps: {
  db: Database;
  fetchImpl?: typeof fetch;
  onArrived?: (tenantId: string, orderId: string) => Promise<unknown>;
  now?: Date;
  log?: { warn: (o: object, m: string) => void };
  /** Solo estas tiendas (por defecto, todas las que tienen Dropi conectado). */
  tenantIds?: string[];
}) {
  const now = deps.now ?? new Date();
  const tenants = deps.tenantIds
    ? deps.tenantIds.map((tenantId) => ({ tenantId }))
    : await deps.db.select({ tenantId: schema.dropiRoutes.tenantId }).from(schema.dropiRoutes);
  let arrived = 0;
  for (const { tenantId } of tenants) {
    const list = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({ id: orders.id, trackingCode: orders.trackingCode, transfer: orders.transfer })
        .from(orders)
        .where(sql`${orders.transfer}->>'status' = 'solicitado'`)
        .limit(50),
    );
    for (const o of list) {
      const t = o.transfer;
      if (!t || !o.trackingCode) continue;
      if (t.checkedAt && now.getTime() - new Date(t.checkedAt).getTime() < TRACK_EVERY_MS) continue;
      let moves: Awaited<ReturnType<typeof fetchTracking>>;
      try {
        moves = await fetchTracking(o.trackingCode, deps.fetchImpl);
      } catch (err) {
        deps.log?.warn(
          { err: (err as Error).message, orderId: o.id },
          "no se pudo leer el rastreo",
        );
        continue;
      }
      const dest = agencyKey(t.toAgency);
      const requested = new Date(t.requestedAt).getTime();
      const there = moves.find((m) => m.at.getTime() >= requested && agencyOfMove(m.text) === dest);
      const last = moves[0];
      const done = await withTenant(deps.db, tenantId, async (tx) => {
        await tx
          .update(orders)
          .set({
            transfer: {
              ...t,
              checkedAt: now.toISOString(),
              lastMove: last
                ? { text: last.text, at: last.at.toISOString() }
                : (t.lastMove ?? null),
            },
          })
          .where(eq(orders.id, o.id));
        if (!there) return false;
        // Si Dropi ya lo movió (p. ej. entregado), no se toca: el asesor lo revisa.
        const r = await transferArrived(tx, o.id, { id: null, name: "" }, there.at).catch((err) => {
          if (err instanceof ReassignError) return null;
          throw err;
        });
        return Boolean(r);
      });
      if (done) {
        arrived++;
        await deps.onArrived?.(tenantId, o.id);
      }
    }
  }
  return { arrived };
}
