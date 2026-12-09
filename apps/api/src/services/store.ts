/**
 * Inventario propio (tiendas con local físico): modo de la tienda, ficha del local, stock y
 * pedidos apartados. Las tiendas en dropshipping no pasan por aquí: su flujo sigue con Dropi.
 *
 * Stock: `products.stock` es lo DISPONIBLE para vender (null = no se controla). Un pedido
 * confirmado aparta sus unidades (baja el disponible); si se cancela o vence, se liberan.
 * Marcarlo vendido no cambia el stock (ya estaba apartado). Cada cambio queda en
 * `stock_movements` con el saldo resultante.
 */
import { schema, type Tx } from "@chatea/db";
import {
  DEFAULT_LOCAL_DELIVERY,
  EMPTY_LOCATION,
  type InventoryMode,
  type LocalDelivery,
  type LocalDeliveryConfig,
  type OrderStage,
  OWN_STOCK_STAGES,
  type StoreLocation,
} from "@chatea/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { advanceLead } from "./leads.js";

const { tenantSettings, products, stockMovements, orders, orderEvents } = schema;

export interface StoreConfig {
  mode: InventoryMode;
  location: StoreLocation;
  delivery: LocalDeliveryConfig;
  currency: string;
}

/** Modo de la tienda con sus valores por defecto (dropshipping si no hay nada guardado). */
export async function loadStore(tx: Tx): Promise<StoreConfig> {
  const [s] = await tx
    .select({
      mode: tenantSettings.inventoryMode,
      location: tenantSettings.storeLocation,
      delivery: tenantSettings.localDelivery,
      currency: tenantSettings.currency,
    })
    .from(tenantSettings)
    .limit(1);
  return {
    mode: s?.mode === "propio" ? "propio" : "dropshipping",
    location: { ...EMPTY_LOCATION, ...(s?.location ?? {}) },
    delivery: { ...DEFAULT_LOCAL_DELIVERY, ...(s?.delivery ?? {}) },
    currency: s?.currency ?? "USD",
  };
}

/** Etapa con la que nace un pedido de inventario propio según cómo lo recibe el cliente. */
export const stageForDelivery = (entrega: LocalDelivery | undefined): OrderStage =>
  entrega === "domicilio" ? "por_entregar" : entrega === "agencia" ? "por_enviar" : "apartado";

export class StockError extends Error {}

/** Cambia el disponible de un producto y deja el movimiento. Devuelve el nuevo saldo. */
async function move(
  tx: Tx,
  productId: string,
  delta: number,
  m: { reason: string; orderId?: string | null; userId?: string | null; note?: string },
) {
  const [p] = await tx
    .update(products)
    .set({ stock: sql`${products.stock} + ${delta}` })
    .where(and(eq(products.id, productId), sql`${products.stock} is not null`))
    .returning({ stock: products.stock });
  if (!p) return null; // el producto no controla stock
  const balance = p.stock ?? 0;
  await tx.insert(stockMovements).values({
    productId,
    delta,
    reason: m.reason,
    balance,
    orderId: m.orderId ?? null,
    userId: m.userId ?? null,
    note: m.note ?? "",
  });
  return balance;
}

/** Aparta las unidades de un pedido (solo de los productos que controlan stock). */
export async function reserveForOrder(
  tx: Tx,
  order: { id: string; items: { productId: string | null; quantity: number }[] },
) {
  for (const i of order.items) {
    if (!i.productId || i.quantity <= 0) continue;
    await move(tx, i.productId, -i.quantity, { reason: "apartado", orderId: order.id });
  }
}

/** Devuelve al stock lo que apartó un pedido (cancelado, no vino o vencido). Idempotente. */
export async function releaseForOrder(tx: Tx, orderId: string, userId?: string | null) {
  const rows = await tx
    .select({ productId: stockMovements.productId, delta: stockMovements.delta })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.orderId, orderId),
        inArray(stockMovements.reason, ["apartado", "liberado"]),
      ),
    );
  const pending = new Map<string, number>();
  for (const r of rows) pending.set(r.productId, (pending.get(r.productId) ?? 0) + r.delta);
  for (const [productId, net] of pending) {
    if (net >= 0) continue; // ya se liberó
    await move(tx, productId, -net, { reason: "liberado", orderId, userId });
  }
}

/** Entrada de mercadería, ajuste o venta en mostrador; `set` fija el disponible. */
export async function adjustStock(
  tx: Tx,
  productId: string,
  input: { delta?: number; set?: number | null; reason: string; note?: string; userId: string },
) {
  const [p] = await tx
    .select({ stock: products.stock })
    .from(products)
    .where(eq(products.id, productId));
  if (!p) throw new StockError("El producto no existe.");
  if (input.set === null) {
    await tx.update(products).set({ stock: null }).where(eq(products.id, productId));
    return null;
  }
  if (input.set !== undefined) {
    const current = p.stock;
    if (current === null) {
      await tx.update(products).set({ stock: input.set }).where(eq(products.id, productId));
      await tx.insert(stockMovements).values({
        productId,
        delta: input.set,
        reason: "ajuste",
        balance: input.set,
        userId: input.userId,
        note: input.note || "Stock inicial",
      });
      return input.set;
    }
    const delta = input.set - current;
    if (!delta) return current;
    return move(tx, productId, delta, { ...input, reason: "ajuste" });
  }
  if (!input.delta) return p.stock;
  if (p.stock === null)
    throw new StockError("Activa el control de stock de este producto primero.");
  return move(tx, productId, input.delta, input);
}

/**
 * Apartados vencidos: pasan a cancelado y liberan su stock. Se ejecuta al abrir los pedidos
 * y antes de que el bot responda (no hace falta una tarea programada).
 */
export async function expireHolds(tx: Tx, store: StoreConfig, now = new Date()) {
  if (store.mode !== "propio" || !store.delivery.horasApartado) return 0;
  const limit = new Date(now.getTime() - store.delivery.horasApartado * 3600_000);
  const expired = await tx
    .select({ id: orders.id, conversationId: orders.conversationId })
    .from(orders)
    .where(and(eq(orders.stage, "apartado"), lt(orders.createdAt, limit)));
  for (const o of expired) {
    await tx.update(orders).set({ stage: "cancelado" }).where(eq(orders.id, o.id));
    await releaseForOrder(tx, o.id);
    await tx.insert(orderEvents).values({
      orderId: o.id,
      source: "sistema",
      stage: "cancelado",
      message: `Apartado vencido: el cliente no retiró en ${store.delivery.horasApartado} h. Se liberó el stock.`,
    });
    if (o.conversationId)
      await advanceLead(tx, o.conversationId, "perdido", {
        force: true,
        lostReason: "no_retiro",
      });
  }
  return expired.length;
}

/** ¿El pedido es de inventario propio y sigue pendiente de entregar? */
export const isOwnStockOpen = (stage: string) => OWN_STOCK_STAGES.includes(stage as OrderStage);
