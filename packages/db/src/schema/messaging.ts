import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth.js";
import { products } from "./catalog.js";
import { tenantId, timestamps } from "./columns.js";

/** Número de WhatsApp Business conectado por la tienda (Cloud API de Meta). */
export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** whatsapp | whatsapp_qr | messenger | instagram */
    kind: text("kind").notNull().default("whatsapp"),
    name: text("name").notNull(),
    phoneNumberId: text("phone_number_id").notNull(),
    wabaId: text("waba_id").notNull(),
    displayPhone: text("display_phone").notNull().default(""),
    verifiedName: text("verified_name").notNull().default(""),
    accessTokenEnc: text("access_token_enc").notNull(),
    appSecretEnc: text("app_secret_enc").notNull(),
    /** PIN de verificación en dos pasos (cifrado) cuando Selichat registró el número. */
    twoStepPinEnc: text("two_step_pin_enc"),
    /** Píxel de WhatsApp (dataset de Meta) del número: mide ventas de anuncios de clic a WhatsApp. */
    metaDatasetId: text("meta_dataset_id"),
    /**
     * Messenger / Instagram: app de Meta que conectó la página. Sus propios envíos vuelven como
     * «eco» por el webhook y se reconocen por este id (no son respuestas desde Business Suite).
     */
    metaAppId: text("meta_app_id"),
    /** Token que se pega en Meta para verificar el webhook (no es secreto crítico). */
    verifyToken: text("verify_token").notNull(),
    status: text("status").notNull().default("pendiente"), // pendiente | activo | error
    lastError: text("last_error"),
    webhookVerifiedAt: timestamp("webhook_verified_at", { withTimezone: true }),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("channels_tenant_idx").on(t.tenantId)],
);

/**
 * Enrutamiento del webhook SIN RLS: el webhook llega sin sesión y necesita saber
 * a qué tenant pertenece el canal antes de poder leer nada. Solo ids, nada secreto.
 */
export const channelRoutes = pgTable("channel_routes", {
  channelId: uuid("channel_id")
    .primaryKey()
    .references(() => channels.id, { onDelete: "cascade" }),
  tenantId: text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  phoneNumberId: text("phone_number_id").notNull().unique(),
});

export interface AdReferral {
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  headline?: string;
  body?: string;
  ctwaClid?: string;
  /** image | video: lo que mostraba el anuncio. */
  mediaType?: string;
  /** Enlaces de Meta a la imagen o video del anuncio (pueden vencer con el tiempo). */
  imageUrl?: string;
  videoUrl?: string;
  thumbnailUrl?: string;
}

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** Teléfono internacional solo dígitos (ej. 593991234567) = wa_id de WhatsApp. */
    phone: text("phone").notNull(),
    name: text("name"),
    profileName: text("profile_name"),
    city: text("city"),
    /** Primer anuncio por el que llegó (Click-to-WhatsApp). */
    sourceAdId: text("source_ad_id"),
    ctwaClid: text("ctwa_clid"),
    referral: jsonb("referral").$type<AdReferral>(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("contacts_tenant_phone_uq").on(t.tenantId, t.phone)],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("abierta"), // abierta | cerrada
    assignedUserId: text("assigned_user_id").references(() => user.id, { onDelete: "set null" }),
    botPaused: boolean("bot_paused").notNull().default(false),
    /** Producto activado por disparador (anuncio o palabra clave); lo usa el agente en la Fase 3. */
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    labels: text("labels").array().notNull().default([]),
    unreadCount: integer("unread_count").notNull().default(0),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    lastMessagePreview: text("last_message_preview").notNull().default(""),
    /** Último mensaje del cliente: abre la ventana de 24 h para mensajes libres. */
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    /** Datos del pedido que va completando el agente de ventas (ver @chatea/shared/checkout). */
    checkoutState: jsonb("checkout_state").$type<Record<string, string>>().notNull().default({}),
    /** Cuándo se envió el embudo inicial del producto, o se omitió porque ya conversaban. */
    funnelSentAt: timestamp("funnel_sent_at", { withTimezone: true }),
    /** Por qué la IA pasó la conversación a un humano (se muestra en la bandeja). */
    handoffReason: text("handoff_reason"),
    /** Recordatorios ya enviados desde el último mensaje del cliente (se reinicia al escribir). */
    followUpsSent: integer("follow_ups_sent").notNull().default(0),
    /**
     * Lead (embudo de ventas, como Kommo):
     * interesado | datos | ganado | en_agencia | cerrado | perdido (ver @chatea/shared leads).
     * Avanza solo con la IA y los pedidos; un asesor puede moverlo a mano.
     */
    leadStage: text("lead_stage").notNull().default("interesado"),
    leadStageAt: timestamp("lead_stage_at", { withTimezone: true }).notNull().defaultNow(),
    /** Motivo cuando el lead se pierde (precio, sin cobertura, no responde…). */
    lostReason: text("lost_reason"),
    /**
     * Archivada: el lead terminó (cerrado 72 h / perdido 48 h) y salió de la bandeja y del
     * tablero, pero se conserva. Si el cliente vuelve a escribir, se desarchiva.
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Cuándo se borraron sus mensajes (6 meses archivada); queda el resumen del lead. */
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("conversations_tenant_archived_idx").on(t.tenantId, t.archivedAt),
    index("conversations_tenant_lead_idx").on(t.tenantId, t.leadStage, t.leadStageAt),
    uniqueIndex("conversations_contact_channel_uq").on(t.tenantId, t.contactId, t.channelId),
    index("conversations_tenant_last_idx").on(t.tenantId, t.lastMessageAt),
  ],
);

export interface MessageMedia {
  /** id de media en Meta (entrante) o null si se envió por URL. */
  waMediaId?: string | null;
  url?: string | null;
  mimeType?: string | null;
  filename?: string | null;
  caption?: string | null;
}

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(), // in | out
    author: text("author").notNull(), // cliente | humano | ia | sistema
    authorUserId: text("author_user_id").references(() => user.id, { onDelete: "set null" }),
    type: text("type").notNull(), // text | image | audio | video | document | sticker | location | template | interactive | button | reaction | contacts | unsupported
    body: text("body").notNull().default(""),
    media: jsonb("media").$type<MessageMedia>(),
    /** Datos extra según el tipo (ubicación, botón pulsado, plantilla enviada…). */
    data: jsonb("data").$type<Record<string, unknown>>(),
    replyToWaId: text("reply_to_wa_id"),
    waMessageId: text("wa_message_id"),
    status: text("status").notNull().default("pendiente"), // pendiente | enviado | entregado | leido | fallido | recibido
    error: jsonb("error").$type<{ code?: number; title?: string; detail?: string }>(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Meta reintenta webhooks: el id de WhatsApp deduplica.
    uniqueIndex("messages_tenant_wa_id_uq").on(t.tenantId, t.waMessageId),
    index("messages_conversation_idx").on(t.conversationId, t.sentAt),
  ],
);

export const conversationNotes = pgTable(
  "conversation_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("conversation_notes_conv_idx").on(t.conversationId)],
);

/** Respuestas rápidas del equipo: se insertan en el chat escribiendo «/atajo». */
export const quickReplies = pgTable(
  "quick_replies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /** Atajo sin la barra: «precio», «envio»… */
    shortcut: text("shortcut").notNull(),
    body: text("body").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("quick_replies_tenant_shortcut_uq").on(t.tenantId, t.shortcut)],
);

/** Plantillas HSM de WhatsApp, sincronizadas con Meta. */
export const messageTemplates = pgTable(
  "message_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    metaId: text("meta_id"),
    name: text("name").notNull(),
    language: text("language").notNull(),
    category: text("category").notNull(), // MARKETING | UTILITY | AUTHENTICATION
    status: text("status").notNull(), // APPROVED | PENDING | REJECTED | PAUSED | DISABLED
    rejectedReason: text("rejected_reason"),
    components: jsonb("components").$type<Record<string, unknown>[]>().notNull().default([]),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("message_templates_channel_name_lang_uq").on(t.channelId, t.name, t.language),
  ],
);

/** Cada ejecución del agente IA: costo (tokens), latencia, herramientas usadas y errores. */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    agent: text("agent").notNull(),
    model: text("model").notNull().default(""),
    status: text("status").notNull(), // ok | error | omitido
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    steps: integer("steps").notNull().default(0),
    toolCalls: jsonb("tool_calls")
      .$type<{ name: string; input: unknown }[]>()
      .notNull()
      .default([]),
    reply: text("reply").notNull().default(""),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("agent_runs_conv_idx").on(t.conversationId, t.createdAt),
    index("agent_runs_tenant_created_idx").on(t.tenantId, t.createdAt),
  ],
);
