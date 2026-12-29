import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { organization } from "./auth.js";
import { products } from "./catalog.js";
import { tenantId, timestamps } from "./columns.js";
import { contacts, conversations } from "./messaging.js";

const money = (name: string) => numeric(name, { precision: 12, scale: 2 });

/** Datos de entrega del comprador final (lo que se sube a Dropi). */
export interface OrderCustomer {
  nombre: string;
  apellido: string;
  telefono: string;
  provincia: string;
  ciudad: string;
  direccion: string;
  referencia?: string;
  /** Oficina donde retira (p. ej. agencia Servientrega) en vez de entrega a domicilio. */
  agencia?: string;
  email?: string;
}

export interface OrderItem {
  productId: string | null;
  name: string;
  quantity: number;
  /** Precio unitario de venta (total / cantidad). */
  unitPrice: string;
  dropiProductId: string | null;
  dropiVariationId: string | null;
  variant?: string;
  /** Combo con ID propio en Dropi: unidades y precio por unidad que se suben (1 × total). */
  dropiQuantity?: number;
  dropiPrice?: string;
  /** Oferta compuesta: productos de Dropi que se suben junto a esta línea. */
  dropiExtras?: {
    dropiProductId: string;
    dropiVariationId?: string | null;
    quantity: number;
    /** Precio por unidad declarado en Dropi. */
    price: string;
  }[];
}

/** Resultado de la huella del comprador al momento de subir. */
export interface OrderRisk {
  orders: number;
  delivered: number;
  returned: number;
  cancelled: number;
  deliveryRate: number | null;
  blocked: boolean;
  reason?: string;
  /** tienda = historial de la tienda (token); dropi_global = huella digital de Dropi (MCP). */
  source?: "tienda" | "dropi_global";
  buyerType?: string;
  riskLabel?: string;
  returnRate?: number | null;
}

/**
 * Pedidos de la tienda. `stage` es la etapa canónica (ver ORDER_STAGES en @chatea/shared);
 * `dropiStatus` el estado crudo que manda Dropi.
 */
/** Seguimiento del retiro en agencia: qué dijo el cliente y quién lo anotó. */
export interface OrderPickup {
  /** confirmo | no_contesta | retirado | no_quiere */
  status: string;
  /** Mensaje del chat con la foto del comprobante de retiro (cuando la envió el cliente). */
  photoMessageId?: string | null;
  note?: string;
  /** Día en que dijo que retira (AAAA-MM-DD). */
  promisedFor?: string | null;
  /** Próxima gestión agendada (ISO): hasta ese día no aparece en «Para hoy». */
  nextAt?: string | null;
  by?: string | null;
  at: string;
}

/**
 * Traslado de un paquete parado a otra agencia de la misma provincia para un comprador nuevo.
 * El asesor lo pide a Servientrega (chat o llamada); mientras no llega, el pedido sigue «En
 * tránsito» aunque Dropi diga que está en oficina (es la agencia de origen).
 */
export interface OrderTransfer {
  /** solicitado: pedido a Servientrega · llego: ya está en la agencia nueva. */
  status: "solicitado" | "llego";
  /** Pedido del cliente que no retiró (queda cancelado). */
  fromOrderId: string;
  /** Registro (NOMBRE---SECTOR---DIRECCIÓN) de la agencia donde estaba el paquete. */
  fromAgency: string;
  /** Agencia a la que se traslada (la del comprador nuevo). */
  toAgency: string;
  requestedAt: string;
  arrivedAt?: string | null;
  by?: string | null;
  /** Último movimiento en el rastreo de Servientrega y cuándo se consultó (ISO). */
  lastMove?: { text: string; at: string } | null;
  checkedAt?: string | null;
  /** Para deshacer si Servientrega no lo traslada: cómo estaban los dos pedidos antes. */
  undo: {
    to: Record<string, unknown>;
    from: Record<string, unknown>;
  };
}

/**
 * Lo que dice el rastreo público de la transportadora (Servientrega) cuando el pedido está en
 * novedad: el motivo, si después entró a una agencia y marcas sin detalle para revisar.
 */
export interface OrderCourier {
  checkedAt: string;
  lastMove?: { text: string; at: string } | null;
  /** Motivo de la última novedad (movimiento que Servientrega marca «DEVUELTO»). */
  novedad?: { text: string; at: string } | null;
  /** Marca sin detalle después del motivo (p. ej. «Novedad en CS»): que la revise un asesor. */
  review?: { text: string; at: string } | null;
  /** Entró a esta agencia después de la novedad: el pedido pasó a «En agencia». */
  agency?: { name: string; at: string } | null;
}

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    stage: text("stage").notNull().default("pendiente_subida"),
    source: text("source").notNull().default("ia"), // ia | humano
    customer: jsonb("customer").$type<OrderCustomer>().notNull(),
    items: jsonb("items").$type<OrderItem[]>().notNull().default([]),
    total: money("total").notNull(),
    currency: text("currency").notNull(),
    rateType: text("rate_type").notNull().default("CON RECAUDO"),
    shippingCost: money("shipping_cost"),
    /** Costo de proveedor en Dropi de todo el pedido (al subirlo); con el envío da la ganancia. */
    supplierCost: money("supplier_cost"),
    dropiOrderId: text("dropi_order_id"),
    dropiStatus: text("dropi_status"),
    carrier: text("carrier"),
    trackingCode: text("tracking_code"),
    /** URL del PDF/imagen de la guía cuando Dropi la entrega (se adjunta al aviso de guía). */
    guideUrl: text("guide_url"),
    /** Gestión del retiro mientras el pedido espera en la agencia (ver @chatea/shared pickup). */
    pickup: jsonb("pickup").$type<OrderPickup>(),
    uploadError: text("upload_error"),
    uploadAttempts: integer("upload_attempts").notNull().default(0),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
    risk: jsonb("risk").$type<OrderRisk>(),
    /** Traslado del paquete a otra agencia (pedido que tomó un paquete parado de otra agencia). */
    transfer: jsonb("transfer").$type<OrderTransfer>(),
    /** Rastreo de la transportadora para pedidos en novedad (motivo, llegada a agencia). */
    courier: jsonb("courier").$type<OrderCourier>(),
    notes: text("notes").notNull().default(""),
    ...timestamps,
  },
  (t) => [
    index("orders_tenant_stage_idx").on(t.tenantId, t.stage, t.createdAt),
    index("orders_tenant_dropi_idx").on(t.tenantId, t.dropiOrderId),
    // Un pedido vivo por conversación: confirmar dos veces no duplica la venta.
    uniqueIndex("orders_conversation_open_uq")
      .on(t.conversationId)
      .where(sql`${t.stage} <> 'cancelado' and ${t.conversationId} is not null`),
  ],
);

/** Historial del pedido: cambios de Dropi, de la IA y de los asesores. */
export const orderEvents = pgTable(
  "order_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // dropi | ia | humano | sistema
    rawStatus: text("raw_status"),
    stage: text("stage"),
    message: text("message").notNull().default(""),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("order_events_order_idx").on(t.orderId, t.createdAt)],
);

/**
 * Enrutamiento del webhook de Dropi: secreto de la URL → tenant.
 * Sin RLS a propósito (como channel_routes): se consulta antes de conocer el tenant.
 */
export const dropiRoutes = pgTable("dropi_routes", {
  secret: text("secret").primaryKey(),
  tenantId: text("tenant_id")
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: "cascade" }),
});

/**
 * Tiendas con el aviso de ventas por Telegram activo. Sin RLS (como dropi_routes): la tarea
 * periódica las recorre sin abrir tienda por tienda. La configuración va cifrada en integrations.
 */
export const telegramTenants = pgTable("telegram_tenants", {
  tenantId: text("tenant_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
});

/**
 * Tiendas con las llamadas automáticas de retiro activas. Sin RLS (como telegram_tenants): la
 * tarea periódica las recorre sin abrir tienda por tienda. La configuración va en integrations.
 */
export const autoCallTenants = pgTable("auto_call_tenants", {
  tenantId: text("tenant_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
});

/** URL secreta por tienda para recibir pedidos de su tienda web (sin sesión, como Dropi). */
export const webOrderRoutes = pgTable("web_order_routes", {
  secret: text("secret").primaryKey(),
  tenantId: text("tenant_id")
    .notNull()
    .unique()
    .references(() => organization.id, { onDelete: "cascade" }),
});

/**
 * Provincias y ciudades de Dropi por país (las mismas para todas las tiendas): se cargan una
 * vez y la IA verifica ciudades sin consultar a Dropi en cada mensaje. Sin RLS: es catálogo
 * geográfico, no datos de una tienda.
 */
export const dropiPlaces = pgTable(
  "dropi_places",
  {
    country: text("country").notNull(),
    kind: text("kind").notNull(), // department | city
    id: integer("id").notNull(),
    name: text("name").notNull(),
    departmentId: integer("department_id"),
    code: text("code").notNull().default(""), // department_code o cod_dane
    zipCode: text("zip_code").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.country, t.kind, t.id] })],
);
