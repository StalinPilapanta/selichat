/**
 * Cobro de Selichat a las tiendas: prueba gratis, mensualidad y comprobantes de pago.
 * Sin RLS a propósito (como dropi_routes): son datos de la plataforma, no de la tienda. Las
 * rutas de la tienda filtran siempre por su tenant_id; solo el panel del dueño ve todo.
 */
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth.js";

const money = (name: string) => numeric(name, { precision: 12, scale: 2 });

export const subscriptions = pgTable("subscriptions", {
  tenantId: text("tenant_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }).notNull(),
  /** Pagado hasta (incluido); null = nunca pagó. */
  paidUntil: timestamp("paid_until", { withTimezone: true }),
  /** Suspendida a mano por el dueño de Selichat (gana sobre todo lo demás). */
  suspended: boolean("suspended").notNull().default(false),
  /** Sin cobro (tiendas propias, demos, aliados). */
  exempt: boolean("exempt").notNull().default(false),
  /** Mensualidad en USD de esta tienda. */
  price: money("price").notNull().default("50.00"),
  notes: text("notes").notNull().default(""),
  /** Complementos ({ telegram: { active, price, since } }); ver ADDONS en @chatea/shared. */
  addons: jsonb("addons").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** transferencia | deuna | payphone | dropi | manual */
    method: text("method").notNull(),
    amount: money("amount").notNull(),
    months: integer("months").notNull().default(1),
    reference: text("reference").notNull().default(""),
    receiptUrl: text("receipt_url"),
    /** pendiente | aprobado | rechazado */
    status: text("status").notNull().default("pendiente"),
    rejectReason: text("reject_reason"),
    submittedBy: text("submitted_by").references(() => user.id, { onDelete: "set null" }),
    reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    /** Hasta cuándo quedó pagado al aprobarlo. */
    coversUntil: timestamp("covers_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("payments_tenant_idx").on(t.tenantId, t.createdAt),
    index("payments_status_idx").on(t.status, t.createdAt),
  ],
);

/** Ajustes de la plataforma (p. ej. a dónde transferir). Clave → valor. */
export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
