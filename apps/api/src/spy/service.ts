/**
 * Espía de productos (estilo Dropkiller): una vez al día se recorre el catálogo de Dropi de
 * cada país con stock y se guarda una foto. Las ventas se estiman con lo que baja el stock de
 * un día a otro: si sube es reposición y no cuenta; si cae de golpe a 0 desde mucho stock,
 * suele ser el proveedor que pausó el producto, tampoco cuenta.
 *
 * El catálogo es el mismo para todas las tiendas de un país: basta una tienda con Dropi
 * conectado por cuenta (MCP) para leerlo.
 */
import { type Database, schema } from "@chatea/db";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { DropiCatalogProduct } from "../dropi/client.js";
import { type DropiDeps, loadDropi } from "../orders/service.js";

const { dropiCatalog, dropiStockSnapshots, dropiRoutes } = schema;

const PAGE_SIZE = 100;
/** Tope de páginas por pasada (30.000 productos). */
const MAX_PAGES = 300;
/** Desde cuánto stock una caída directa a 0 se toma como producto pausado, no como venta. */
const PAUSE_FROM = 100;

/** Día (YYYY-MM-DD) en Ecuador: la foto es una por día local. */
export function localDay(d = new Date(), timeZone = "America/Guayaquil") {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
}

/** Unidades vendidas estimadas entre dos fotos seguidas. */
export function soldBetween(prev: number, cur: number) {
  if (cur >= prev) return 0; // igual o reposición
  if (cur === 0 && prev >= PAUSE_FROM) return 0; // producto pausado o agotado de golpe
  return prev - cur;
}

/** Resumen de una serie de fotos ordenada por día. */
export function salesFromSeries(series: { day: string; stock: number }[]) {
  let sold = 0;
  let daysSelling = 0;
  for (let k = 1; k < series.length; k++) {
    const prev = series[k - 1];
    const cur = series[k];
    if (!prev || !cur) continue;
    const s = soldBetween(prev.stock, cur.stock);
    sold += s;
    if (s > 0) daysSelling++;
  }
  return { sold, daysSelling, days: Math.max(series.length - 1, 0) };
}

type Pager = (start: number, size: number) => Promise<DropiCatalogProduct[]>;

/** Recorre el catálogo completo, página por página, hasta que una venga vacía. */
export async function readCatalog(page: Pager, pauseMs = 250) {
  const out = new Map<string, DropiCatalogProduct>();
  for (let p = 0; p < MAX_PAGES; p++) {
    const list = await page(p * PAGE_SIZE, PAGE_SIZE);
    if (!list.length) break;
    for (const it of list) out.set(it.id, it);
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
  }
  return [...out.values()];
}

/** Guarda el catálogo y la foto del día (repetirla el mismo día la sobrescribe). */
export async function saveSnapshot(
  db: Database,
  country: string,
  day: string,
  list: DropiCatalogProduct[],
) {
  const money = (v: number | null) => (v == null ? null : v.toFixed(2));
  for (let k = 0; k < list.length; k += 500) {
    const chunk = list.slice(k, k + 500);
    await db
      .insert(dropiCatalog)
      .values(
        chunk.map((p) => ({
          country,
          productId: p.id,
          name: p.name.slice(0, 300),
          sku: p.sku === "null" ? "" : p.sku,
          cost: money(p.cost),
          suggestedPrice: money(p.suggestedPrice),
          stock: p.stock,
          imageUrl: p.imageUrl,
          categories: p.categories,
          supplierId: p.supplierId,
          seenOn: day,
        })),
      )
      .onConflictDoUpdate({
        target: [dropiCatalog.country, dropiCatalog.productId],
        set: {
          name: sql`excluded.name`,
          sku: sql`excluded.sku`,
          cost: sql`excluded.cost`,
          suggestedPrice: sql`excluded.suggested_price`,
          stock: sql`excluded.stock`,
          imageUrl: sql`excluded.image_url`,
          categories: sql`excluded.categories`,
          supplierId: sql`excluded.supplier_id`,
          seenOn: sql`excluded.seen_on`,
          updatedAt: new Date(),
        },
      });
    const withStock = chunk.filter((p) => p.stock != null);
    if (withStock.length)
      await db
        .insert(dropiStockSnapshots)
        .values(withStock.map((p) => ({ country, productId: p.id, day, stock: p.stock as number })))
        .onConflictDoUpdate({
          target: [
            dropiStockSnapshots.country,
            dropiStockSnapshots.productId,
            dropiStockSnapshots.day,
          ],
          set: { stock: sql`excluded.stock` },
        });
  }
}

/**
 * Pasada diaria: por cada país con al menos una tienda conectada por cuenta (MCP) y sin foto
 * de hoy, lee el catálogo y la guarda. Pensada para correr cada hora: lo que ya está hecho
 * hoy se salta con una sola consulta.
 */
export async function runCatalogSnapshots(deps: DropiDeps, now = new Date()) {
  const day = localDay(now);
  const done = new Set<string>();
  const result: { country: string; products: number }[] = [];
  const tenants = await deps.db.select({ tenantId: dropiRoutes.tenantId }).from(dropiRoutes);
  for (const { tenantId } of tenants) {
    const dropi = await loadDropi(deps, tenantId).catch(() => null);
    const page = dropi?.client.catalogPage?.bind(dropi.client);
    if (!dropi || !page || dropi.config.authError) continue;
    const country = dropi.config.country;
    if (done.has(country)) continue;
    const [already] = await deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(dropiStockSnapshots)
      .where(and(eq(dropiStockSnapshots.country, country), eq(dropiStockSnapshots.day, day)));
    if ((already?.n ?? 0) > 0) {
      done.add(country);
      continue;
    }
    try {
      const list = await readCatalog(page);
      if (!list.length) continue; // esta cuenta no pudo leerlo: se prueba con otra tienda
      await saveSnapshot(deps.db, country, day, list);
      done.add(country);
      result.push({ country, products: list.length });
    } catch {
      // Falló con esta tienda (autorización, Dropi caído): se intenta con la siguiente.
    }
  }
  return result;
}

export interface SpyProduct {
  productId: string;
  name: string;
  imageUrl: string;
  categories: string[];
  cost: number | null;
  suggestedPrice: number | null;
  margin: number | null;
  stock: number | null;
  supplierId: string;
  /** Unidades vendidas estimadas en el periodo. */
  sold: number;
  /** Días con ventas / días medidos. */
  daysSelling: number;
  days: number;
  perDay: number;
}

/** Ranking por ventas estimadas en los últimos `days` días. */
export async function topProducts(
  db: Database,
  country: string,
  opts: { days: number; q?: string; category?: string; limit?: number; now?: Date },
) {
  const since = new Date((opts.now ?? new Date()).getTime() - opts.days * 86400_000);
  const from = localDay(since);
  // Solo los productos cuyo stock cambió en el periodo (el resto no vendió nada).
  const moved = db
    .select({ productId: dropiStockSnapshots.productId })
    .from(dropiStockSnapshots)
    .where(and(eq(dropiStockSnapshots.country, country), gte(dropiStockSnapshots.day, from)))
    .groupBy(dropiStockSnapshots.productId)
    .having(sql`min(${dropiStockSnapshots.stock}) <> max(${dropiStockSnapshots.stock})`);
  const rows = await db
    .select({
      productId: dropiStockSnapshots.productId,
      day: dropiStockSnapshots.day,
      stock: dropiStockSnapshots.stock,
    })
    .from(dropiStockSnapshots)
    .where(
      and(
        eq(dropiStockSnapshots.country, country),
        gte(dropiStockSnapshots.day, from),
        inArray(dropiStockSnapshots.productId, moved),
      ),
    )
    .orderBy(dropiStockSnapshots.productId, dropiStockSnapshots.day);

  const series = new Map<string, { day: string; stock: number }[]>();
  for (const r of rows) {
    const s = series.get(r.productId) ?? [];
    s.push({ day: r.day, stock: r.stock });
    series.set(r.productId, s);
  }
  const ranked = [...series.entries()]
    .map(([productId, s]) => ({ productId, ...salesFromSeries(s) }))
    .filter((r) => r.sold > 0)
    .sort((a, b) => b.sold - a.sold);
  if (!ranked.length) return [];

  const catalog = await db
    .select()
    .from(dropiCatalog)
    .where(
      and(
        eq(dropiCatalog.country, country),
        inArray(
          dropiCatalog.productId,
          ranked.map((r) => r.productId),
        ),
      ),
    );
  const info = new Map(catalog.map((c) => [c.productId, c]));
  const q = opts.q?.trim().toLowerCase();
  const cat = opts.category?.trim().toLowerCase();
  const num = (v: string | null) => (v == null ? null : Number(v));
  const out: SpyProduct[] = [];
  for (const r of ranked) {
    const c = info.get(r.productId);
    if (!c) continue;
    if (q && !c.name.toLowerCase().includes(q) && c.productId !== q) continue;
    if (cat && !c.categories.some((x) => x.toLowerCase() === cat)) continue;
    const cost = num(c.cost);
    const suggested = num(c.suggestedPrice);
    out.push({
      productId: c.productId,
      name: c.name,
      imageUrl: c.imageUrl,
      categories: c.categories,
      cost,
      suggestedPrice: suggested,
      margin: cost != null && suggested != null ? Number((suggested - cost).toFixed(2)) : null,
      stock: c.stock,
      supplierId: c.supplierId,
      sold: r.sold,
      daysSelling: r.daysSelling,
      days: r.days,
      perDay: r.days ? Number((r.sold / r.days).toFixed(1)) : r.sold,
    });
    if (out.length >= (opts.limit ?? 100)) break;
  }
  return out;
}

/** Qué hay medido: primer y último día con foto y cuántos productos. */
export async function snapshotStatus(db: Database, country: string) {
  const [s] = await db
    .select({
      first: sql<string | null>`min(${dropiStockSnapshots.day})::text`,
      last: sql<string | null>`max(${dropiStockSnapshots.day})::text`,
      days: sql<number>`count(distinct ${dropiStockSnapshots.day})::int`,
    })
    .from(dropiStockSnapshots)
    .where(eq(dropiStockSnapshots.country, country));
  const [c] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(dropiCatalog)
    .where(eq(dropiCatalog.country, country));
  return {
    first: s?.first ?? null,
    last: s?.last ?? null,
    days: s?.days ?? 0,
    products: c?.n ?? 0,
  };
}
