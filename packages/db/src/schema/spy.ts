import {
  date,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Espía de productos: catálogo de Dropi por país (el mismo para todas las tiendas) y una foto
 * diaria del stock de cada producto. Las ventas se estiman con lo que baja el stock de un día
 * a otro. Sin RLS: es información pública del catálogo de Dropi, no datos de una tienda.
 */
export const dropiCatalog = pgTable(
  "dropi_catalog",
  {
    country: text("country").notNull(),
    productId: text("product_id").notNull(),
    name: text("name").notNull(),
    sku: text("sku").notNull().default(""),
    /** Precio de proveedor. */
    cost: numeric("cost", { precision: 12, scale: 2 }),
    suggestedPrice: numeric("suggested_price", { precision: 12, scale: 2 }),
    stock: integer("stock"),
    imageUrl: text("image_url").notNull().default(""),
    categories: text("categories").array().notNull().default([]),
    supplierId: text("supplier_id").notNull().default(""),
    /** Último día en que el producto apareció en el catálogo. */
    seenOn: date("seen_on").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.country, t.productId] })],
);

export const dropiStockSnapshots = pgTable(
  "dropi_stock_snapshots",
  {
    country: text("country").notNull(),
    productId: text("product_id").notNull(),
    day: date("day").notNull(),
    stock: integer("stock").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.country, t.productId, t.day] }),
    index("dropi_stock_snapshots_day_idx").on(t.country, t.day),
  ],
);
