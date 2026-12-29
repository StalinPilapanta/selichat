import { schema, type Tx } from "@chatea/db";
import {
  decryptSecret,
  formatPhone,
  metaUserId,
  normalizeRecipient,
  windowOpen,
} from "@chatea/shared";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  downloadMetaMedia,
  INSTAGRAM_KIND,
  isMetaKind,
  MetaPages,
  type ParsedMeta,
} from "../meta/pages.js";
import { attachPendingOrder } from "../orders/web.js";
import type { InboxEvent } from "../realtime.js";
import { reopenOnInbound } from "../services/leads.js";
import { CHANNEL_ARCHIVED } from "./archived.js";
import {
  Evolution,
  type EvolutionConfig,
  EvolutionError,
  type OwnMessage,
  QR_KIND,
} from "./evolution.js";
import { Graph, type OutgoingPayload } from "./graph.js";
import { type InboundMessage, type ParsedWebhook, previewOf, type StatusUpdate } from "./parse.js";

const { channels, contacts, conversations, messages, messageTemplates, products, productTriggers } =
  schema;

export interface WaConfig {
  encryptionKey: string;
  graphVersion: string;
  fetchImpl?: typeof fetch;
  /** Servicio de WhatsApp por QR (Evolution API); sin esto los canales QR no están disponibles. */
  evolution?: EvolutionConfig;
  /** App de Selichat en Meta para Embedded Signup; sin esto el botón no aparece. */
  embeddedSignup?: EmbeddedSignupConfig;
}

export interface EmbeddedSignupConfig {
  appId: string;
  appSecret: string;
  configId: string;
}

export type Channel = typeof channels.$inferSelect;

export function graphFor(ch: Channel, cfg: WaConfig) {
  return new Graph({
    accessToken: decryptSecret(ch.accessTokenEnc, cfg.encryptionKey),
    version: cfg.graphVersion,
    fetchImpl: cfg.fetchImpl,
  });
}

/**
 * Trae de Meta las plantillas del número (estado y texto) y las guarda. Se usa al sincronizar a
 * mano y cuando Meta avisa que una plantilla cambió de estado: una plantilla editada vuelve
 * aprobada con otro texto y otra cantidad de variables, y los avisos deben mandar las nuevas.
 */
export async function syncTemplates(tx: Tx, ch: Channel, cfg: WaConfig) {
  const list = await graphFor(ch, cfg).listTemplates(ch.wabaId);
  for (const t of list) {
    const values = {
      channelId: ch.id,
      metaId: t.id,
      name: t.name,
      language: t.language,
      category: t.category,
      status: t.status,
      rejectedReason: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : null,
      components: t.components ?? [],
    };
    await tx
      .insert(messageTemplates)
      .values(values)
      .onConflictDoUpdate({
        target: [messageTemplates.channelId, messageTemplates.name, messageTemplates.language],
        set: values,
      });
  }
  return list.length;
}

/** Messenger / Instagram: envía con el token de la página (guardado en accessTokenEnc). */
export function metaFor(ch: Channel, cfg: WaConfig) {
  return new MetaPages({
    accessToken: decryptSecret(ch.accessTokenEnc, cfg.encryptionKey),
    version: cfg.graphVersion,
    fetchImpl: cfg.fetchImpl,
  });
}

/** ¿Canal de Messenger o Instagram? Ventana de 24 h como WhatsApp oficial, sin plantillas. */
export const isMeta = (ch: Pick<Channel, "kind">) => isMetaKind(ch.kind);

/** ¿Canal conectado por QR (no oficial)? No tiene ventana de 24 h ni plantillas. */
export const isQr = (ch: Pick<Channel, "kind">) => ch.kind === QR_KIND;
export { CHANNEL_ARCHIVED };

/** En una consulta: ¿la conversación es de un canal QR? (sin ventana de 24 h). */
export const qrConversation = sql<boolean>`coalesce((select ch.kind = 'whatsapp_qr' from channels ch where ch.id = ${conversations.channelId}), false)`;

/** Ventana para escribir texto libre: 24 h en la API oficial; siempre abierta por QR. */
export const canWriteFreely = (qr: boolean | null | undefined, lastInboundAt: Date | null) =>
  Boolean(qr) || windowOpen(lastInboundAt);

export function evolutionFor(cfg: WaConfig) {
  if (!cfg.evolution?.url)
    throw new EvolutionError("El servicio de WhatsApp por QR no está configurado.");
  return new Evolution(cfg.evolution);
}

/**
 * Descarga un archivo recibido, por el canal que lo trajo (WhatsApp oficial, QR o Messenger /
 * Instagram, que mandan el enlace del archivo en vez de un id).
 */
export function downloadChannelMedia(
  ch: Channel,
  cfg: WaConfig,
  mediaId: string,
  url?: string | null,
) {
  if (isMeta(ch)) return downloadMetaMedia(url ?? "", cfg.fetchImpl);
  return isQr(ch)
    ? evolutionFor(cfg).downloadMedia(ch.phoneNumberId, mediaId)
    : graphFor(ch, cfg).downloadMedia(mediaId);
}

/** Un estado nunca retrocede (leído no vuelve a entregado); fallido siempre gana. */
const RANK: Record<string, number> = {
  pendiente: 0,
  enviado: 1,
  entregado: 2,
  leido: 3,
  fallido: 4,
  recibido: 0,
};

/**
 * Texto comparable para palabras clave: sin tildes, sin mayúsculas y sin signos
 * ("¡Colágeno!" → "colageno"), para que el cliente no tenga que escribir exacto.
 */
export const normKeyword = (t: string) =>
  t
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Palabra clave que aparece en el texto como palabras completas, aceptando el plural
 * ("colágenos" coincide con "colágeno", pero "mega" no coincide con "omegas").
 * Si hay varias, gana la más larga ("me interesa el Mega Red" antes que "Mega Red").
 */
export function findKeyword<T extends { value: string }>(body: string, keywords: T[]): T | null {
  const text = ` ${normKeyword(body)} `;
  if (!text.trim()) return null;
  const has = (v: string) => [" ", "s ", "es "].some((end) => text.includes(` ${v}${end}`));
  return (
    keywords
      .map((k) => ({ k, v: normKeyword(k.value) }))
      .filter(({ v }) => v && has(v))
      .sort((a, b) => b.v.length - a.v.length)[0]?.k ?? null
  );
}

/** Producto activo cuyo disparador coincide con el anuncio o con el texto del primer mensaje. */
export async function matchProduct(tx: Tx, msg: InboundMessage): Promise<string | null> {
  if (msg.referral?.sourceId) {
    const [hit] = await tx
      .select({ id: products.id })
      .from(productTriggers)
      .innerJoin(products, eq(products.id, productTriggers.productId))
      .where(
        and(
          eq(productTriggers.kind, "ad_id"),
          eq(productTriggers.value, msg.referral.sourceId),
          eq(products.status, "activo"),
        ),
      );
    if (hit) return hit.id;
  }
  if (!normKeyword(msg.body)) return null;
  const keywords = await tx
    .select({ id: products.id, value: productTriggers.value })
    .from(productTriggers)
    .innerJoin(products, eq(products.id, productTriggers.productId))
    .where(and(eq(productTriggers.kind, "keyword"), eq(products.status, "activo")));
  return findKeyword(msg.body, keywords)?.id ?? null;
}

/** Guarda mensajes y estados de un webhook ya verificado (dentro de withTenant). */
export async function ingestWebhook(
  tx: Tx,
  ch: Channel,
  parsed: ParsedWebhook,
): Promise<InboxEvent[]> {
  const events: InboxEvent[] = [];

  for (const m of parsed.messages.filter((x) => x.phoneNumberId === ch.phoneNumberId)) {
    if (!m.waMessageId || !m.from) continue;
    const [contact] = await tx
      .insert(contacts)
      .values({
        phone: m.from,
        profileName: m.profileName,
        lastSeenAt: m.timestamp,
        sourceAdId: m.referral?.sourceId ?? null,
        ctwaClid: m.referral?.ctwaClid ?? null,
        referral: m.referral,
      })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.phone],
        set: {
          profileName: sql`coalesce(excluded.profile_name, ${contacts.profileName})`,
          lastSeenAt: m.timestamp,
          // El anuncio de origen se guarda solo la primera vez.
          sourceAdId: sql`coalesce(${contacts.sourceAdId}, excluded.source_ad_id)`,
          ctwaClid: sql`coalesce(${contacts.ctwaClid}, excluded.ctwa_clid)`,
          referral: sql`coalesce(${contacts.referral}, excluded.referral)`,
        },
      })
      .returning({
        id: contacts.id,
        name: contacts.name,
        profileName: contacts.profileName,
        phone: contacts.phone,
      });
    if (!contact) continue;

    const [conv] = await tx
      .insert(conversations)
      .values({ contactId: contact.id, channelId: ch.id })
      .onConflictDoUpdate({
        target: [conversations.tenantId, conversations.contactId, conversations.channelId],
        set: { updatedAt: new Date() },
      })
      .returning({ id: conversations.id, productId: conversations.productId });
    if (!conv) continue;

    const [inserted] = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        direction: "in",
        author: "cliente",
        type: m.type,
        body: m.body,
        media: m.media,
        data: m.referral ? { ...(m.data ?? {}), referral: m.referral } : m.data,
        replyToWaId: m.replyToWaId,
        waMessageId: m.waMessageId,
        status: "recibido",
        sentAt: m.timestamp,
      })
      .onConflictDoNothing()
      .returning({ id: messages.id });
    if (!inserted) continue; // reintento de Meta: ya estaba guardado

    const productId = conv.productId ?? (await matchProduct(tx, m));
    const [after] = await tx
      .update(conversations)
      .set({
        status: "abierta",
        lastMessageAt: m.timestamp,
        lastInboundAt: m.timestamp,
        lastMessagePreview: previewOf(m.type, m.body),
        unreadCount: sql`${conversations.unreadCount} + 1`,
        // El cliente respondió: los recordatorios vuelven a empezar.
        followUpsSent: 0,
        productId,
      })
      .where(eq(conversations.id, conv.id))
      .returning({ botPaused: conversations.botPaused });
    // Volvió a escribir: si se había perdido por no responder (o ya salió del tablero), se reabre.
    await reopenOnInbound(tx, conv.id);
    // Tiene un pedido sin chat (tienda web o «Nuevo pedido») y ahora escribe: pasa a esta conversación.
    await attachPendingOrder(tx, conv.id, contact.id);
    events.push({
      type: "message",
      conversationId: conv.id,
      messageId: inserted.id,
      inbound: {
        from: contact.name || contact.profileName || formatPhone(contact.phone),
        preview: previewOf(m.type, m.body).slice(0, 140),
        botActive: !after?.botPaused,
      },
    });
  }

  for (const st of parsed.statuses.filter((x) => x.phoneNumberId === ch.phoneNumberId)) {
    const rows = await applyStatus(tx, st);
    for (const r of rows)
      events.push({
        type: "status",
        conversationId: r.conversationId,
        messageId: r.id,
        status: st.status,
      });
  }

  for (const t of parsed.templates) {
    await tx
      .update(messageTemplates)
      .set({ status: t.status, rejectedReason: t.reason })
      .where(and(eq(messageTemplates.channelId, ch.id), eq(messageTemplates.metaId, t.metaId)));
  }

  await tx
    .update(channels)
    .set({ lastEventAt: new Date(), status: "activo", lastError: null })
    .where(eq(channels.id, ch.id));
  return events;
}

/**
 * Canal QR: mensajes que el dueño escribió desde su propio celular. Se guardan en la
 * conversación como enviados por un humano y el bot se pausa en ese chat para no pisarse.
 * Los que Selichat mismo envió ya existen (mismo id de WhatsApp) y se ignoran.
 */
export async function ingestOwnMessages(
  tx: Tx,
  ch: Channel,
  own: OwnMessage[],
  reason = "Respondiste desde el celular: la IA quedó en pausa en este chat.",
): Promise<InboxEvent[]> {
  const events: InboxEvent[] = [];
  for (const m of own) {
    const [known] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.waMessageId, m.waMessageId));
    if (known) continue;
    const [contact] = await tx
      .insert(contacts)
      .values({ phone: m.to })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.phone],
        set: { updatedAt: new Date() },
      })
      .returning({ id: contacts.id });
    if (!contact) continue;
    const [conv] = await tx
      .insert(conversations)
      .values({ contactId: contact.id, channelId: ch.id })
      .onConflictDoUpdate({
        target: [conversations.tenantId, conversations.contactId, conversations.channelId],
        set: { updatedAt: new Date() },
      })
      .returning({ id: conversations.id });
    if (!conv) continue;
    const [inserted] = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        direction: "out",
        author: "humano",
        type: m.type,
        body: m.body,
        media: m.media,
        data: { ...(m.data ?? {}), desdeCelular: true },
        waMessageId: m.waMessageId,
        status: "enviado",
        sentAt: m.timestamp,
      })
      .onConflictDoNothing()
      .returning({ id: messages.id });
    if (!inserted) continue;
    await tx
      .update(conversations)
      .set({
        status: "abierta",
        lastMessageAt: m.timestamp,
        lastMessagePreview: previewOf(m.type, m.body),
        botPaused: true,
        handoffReason: reason,
      })
      .where(eq(conversations.id, conv.id));
    events.push({ type: "message", conversationId: conv.id, messageId: inserted.id });
  }
  return events;
}

/**
 * Messenger / Instagram: lo que llegó por el webhook. Mensajes y estados como WhatsApp; los
 * ecos (mensajes de la página) que no envió Selichat los escribió alguien desde Facebook,
 * Instagram o Business Suite: se guardan como del equipo y la IA se pausa en ese chat.
 */
export async function ingestMeta(tx: Tx, ch: Channel, parsed: ParsedMeta) {
  const events = await ingestWebhook(tx, ch, parsed);
  const echoes = parsed.echoes.filter(
    (e) => e.phoneNumberId === ch.phoneNumberId && (!e.appId || e.appId !== ch.metaAppId),
  );
  if (echoes.length)
    events.push(
      ...(await ingestOwnMessages(
        tx,
        ch,
        echoes,
        `Respondiste desde ${ch.kind === INSTAGRAM_KIND ? "Instagram" : "Facebook"}: la IA quedó en pausa en este chat.`,
      )),
    );
  for (const r of parsed.reads.filter((x) => x.phoneNumberId === ch.phoneNumberId)) {
    const rows = await tx
      .update(messages)
      .set({ status: "leido" })
      .where(
        and(
          eq(messages.direction, "out"),
          inArray(messages.status, ["enviado", "entregado"]),
          lte(messages.sentAt, r.watermark),
          sql`${messages.conversationId} in (select cv.id from conversations cv join contacts ct on ct.id = cv.contact_id where cv.channel_id = ${ch.id} and ct.phone = ${r.contact})`,
        ),
      )
      .returning({ id: messages.id, conversationId: messages.conversationId });
    for (const m of rows)
      events.push({
        type: "status",
        conversationId: m.conversationId,
        messageId: m.id,
        status: "leido",
      });
  }
  return events;
}

async function applyStatus(tx: Tx, st: StatusUpdate) {
  const lower = Object.entries(RANK)
    .filter(([, r]) => r < (RANK[st.status] ?? 0))
    .map(([k]) => k);
  if (!lower.length) return [];
  return tx
    .update(messages)
    .set({ status: st.status, error: st.error })
    .where(and(eq(messages.waMessageId, st.waMessageId), inArray(messages.status, lower)))
    .returning({ id: messages.id, conversationId: messages.conversationId });
}

/** Mensaje citado al responder. */
export interface ReplyTarget {
  waMessageId: string;
  direction: string;
  /** Texto (o descripción) del mensaje citado, para mostrar la cita. */
  text: string;
}

/** WhatsApp acepta editar un mensaje hasta 15 min después de enviarlo. */
export const EDIT_WINDOW_MS = 15 * 60_000;
/** «Eliminar para todos»: WhatsApp lo acepta hasta ~2 días después (se deja margen). */
export const DELETE_WINDOW_MS = 48 * 3600_000;

export type MessageRow = typeof messages.$inferSelect;
export type MessageActionError =
  | "no_existe"
  | "no_es_tuyo"
  | "solo_qr"
  | "solo_texto"
  | "eliminado"
  | "fuera_de_tiempo"
  | "whatsapp_rechazo";

const fail = (error: MessageActionError, message: string) =>
  ({ ok: false, error, message }) as const;

async function messageWithChannel(tx: Tx, messageId: string) {
  const [row] = await tx
    .select({ msg: messages, phone: contacts.phone, channel: channels })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(eq(messages.id, messageId));
  return row ?? null;
}

const isDeleted = (m: MessageRow) => Boolean(m.data?.deletedAt);

/**
 * Edita el texto de un mensaje enviado. Solo por QR: la API oficial de Meta no permite editar
 * mensajes. Se guarda el texto original la primera vez (data.originalBody).
 */
export async function editMessage(
  tx: Tx,
  cfg: WaConfig,
  messageId: string,
  text: string,
  by: string,
  now = new Date(),
) {
  const row = await messageWithChannel(tx, messageId);
  if (!row) return fail("no_existe", "El mensaje no existe.");
  const m = row.msg;
  if (m.direction !== "out") return fail("no_es_tuyo", "Solo puedes editar mensajes enviados.");
  if (isDeleted(m)) return fail("eliminado", "Ese mensaje ya fue eliminado.");
  if (m.type !== "text") return fail("solo_texto", "Solo se pueden editar mensajes de texto.");
  if (!isQr(row.channel))
    return fail("solo_qr", "WhatsApp oficial (Meta) no permite editar mensajes enviados.");
  if (!m.waMessageId || m.status === "fallido")
    return fail("no_existe", "Ese mensaje no llegó a enviarse: elimínalo y envíalo de nuevo.");
  if (now.getTime() - m.sentAt.getTime() > EDIT_WINDOW_MS)
    return fail("fuera_de_tiempo", "WhatsApp solo deja editar durante 15 minutos.");
  try {
    await evolutionFor(cfg).edit(
      row.channel.phoneNumberId,
      normalizeRecipient(row.phone),
      m.waMessageId,
      text,
    );
  } catch (e) {
    return fail("whatsapp_rechazo", `WhatsApp no aceptó el cambio: ${(e as Error).message}`);
  }
  const [saved] = await tx
    .update(messages)
    .set({
      body: text,
      data: {
        ...(m.data ?? {}),
        originalBody: m.data?.originalBody ?? m.body,
        editedAt: now.toISOString(),
        editedBy: by,
      },
    })
    .where(eq(messages.id, m.id))
    .returning();
  await refreshPreview(tx, m.conversationId);
  return { ok: true, message: saved as MessageRow } as const;
}

/**
 * Elimina un mensaje enviado. Por QR se elimina para todos en WhatsApp; uno que falló (nunca
 * llegó) se quita solo de la bandeja en cualquier canal. El mensaje queda en el historial
 * marcado como eliminado (data.deletedAt) y la IA deja de tenerlo en cuenta.
 */
export async function deleteMessage(
  tx: Tx,
  cfg: WaConfig,
  messageId: string,
  by: string,
  now = new Date(),
) {
  const row = await messageWithChannel(tx, messageId);
  if (!row) return fail("no_existe", "El mensaje no existe.");
  const m = row.msg;
  if (m.direction !== "out") return fail("no_es_tuyo", "Solo puedes eliminar mensajes enviados.");
  if (isDeleted(m)) return fail("eliminado", "Ese mensaje ya fue eliminado.");
  const sent = Boolean(m.waMessageId) && m.status !== "fallido";
  if (sent) {
    if (!isQr(row.channel))
      return fail("solo_qr", "WhatsApp oficial (Meta) no permite eliminar mensajes enviados.");
    if (now.getTime() - m.sentAt.getTime() > DELETE_WINDOW_MS)
      return fail("fuera_de_tiempo", "WhatsApp solo deja eliminar para todos durante 2 días.");
    try {
      await evolutionFor(cfg).deleteForEveryone(
        row.channel.phoneNumberId,
        normalizeRecipient(row.phone),
        m.waMessageId as string,
      );
    } catch (e) {
      return fail("whatsapp_rechazo", `WhatsApp no eliminó el mensaje: ${(e as Error).message}`);
    }
  }
  const [saved] = await tx
    .update(messages)
    .set({ data: { ...(m.data ?? {}), deletedAt: now.toISOString(), deletedBy: by } })
    .where(eq(messages.id, m.id))
    .returning();
  await refreshPreview(tx, m.conversationId);
  return { ok: true, message: saved as MessageRow } as const;
}

/** Vista previa de la lista: el último mensaje que sigue en pie. */
async function refreshPreview(tx: Tx, conversationId: string) {
  const [last] = await tx
    .select({ type: messages.type, body: messages.body })
    .from(messages)
    .where(
      and(eq(messages.conversationId, conversationId), sql`${messages.data}->>'deletedAt' is null`),
    )
    .orderBy(desc(messages.sentAt))
    .limit(1);
  await tx
    .update(conversations)
    .set({ lastMessagePreview: last ? previewOf(last.type, last.body) : "" })
    .where(eq(conversations.id, conversationId));
}

export type SendInput =
  | { kind: "text"; body: string }
  | {
      kind: "media";
      mediaType: "image" | "video" | "audio" | "document";
      url: string;
      caption?: string;
      filename?: string;
    }
  | { kind: "template"; name: string; language: string; params: string[]; preview: string };

export function toPayload(i: SendInput): OutgoingPayload {
  if (i.kind === "text") return { type: "text", text: { body: i.body, preview_url: true } };
  if (i.kind === "media") {
    const media: Record<string, string | boolean> = { link: i.url };
    if (i.caption && i.mediaType !== "audio") media.caption = i.caption;
    if (i.filename && i.mediaType === "document") media.filename = i.filename;
    // Ogg/OPUS (grabado o generado aquí) llega como nota de voz: micrófono y transcripción.
    if (i.mediaType === "audio" && /\.ogg$/i.test(new URL(i.url).pathname)) media.voice = true;
    return { type: i.mediaType, [i.mediaType]: media };
  }
  return {
    type: "template",
    template: {
      name: i.name,
      language: { code: i.language },
      components: i.params.length
        ? [{ type: "body", parameters: i.params.map((text) => ({ type: "text", text })) }]
        : [],
    },
  };
}

/**
 * Registra el mensaje saliente y lo envía a Meta. Si Meta falla, queda como "fallido"
 * con el error, para que la bandeja lo muestre y se pueda reintentar.
 */
/**
 * «Escribiendo…» en el chat del cliente sobre su último mensaje. Nunca falla: si Meta no lo
 * acepta, la respuesta sale igual.
 */
export async function showTyping(tx: Tx, cfg: WaConfig, conversationId: string) {
  const [row] = await tx
    .select({ waId: messages.waMessageId, channel: channels })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "in")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!row?.waId) return false;
  try {
    if (isMeta(row.channel)) {
      const [c] = await tx
        .select({ phone: contacts.phone })
        .from(conversations)
        .innerJoin(contacts, eq(contacts.id, conversations.contactId))
        .where(eq(conversations.id, conversationId));
      if (!c) return false;
      await metaFor(row.channel, cfg).senderAction(
        row.channel.wabaId,
        metaUserId(c.phone),
        "typing_on",
      );
      return true;
    }
    if (isQr(row.channel)) {
      const [c] = await tx
        .select({ phone: contacts.phone })
        .from(conversations)
        .innerJoin(contacts, eq(contacts.id, conversations.contactId))
        .where(eq(conversations.id, conversationId));
      if (!c) return false;
      await evolutionFor(cfg).typing(row.channel.phoneNumberId, c.phone);
      return true;
    }
    await graphFor(row.channel, cfg).typing(row.channel.phoneNumberId, row.waId);
    return true;
  } catch {
    return false;
  }
}

export async function sendToConversation(
  tx: Tx,
  cfg: WaConfig,
  conversationId: string,
  input: SendInput,
  author: { kind: "humano" | "ia" | "sistema"; userId?: string | null },
  /** Mensaje al que responde (cita), con su id de WhatsApp. */
  replyTo?: ReplyTarget | null,
) {
  const [row] = await tx
    .select({ conv: conversations, phone: contacts.phone, channel: channels })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .innerJoin(channels, eq(channels.id, conversations.channelId))
    .where(eq(conversations.id, conversationId));
  if (!row) return null;

  const type =
    input.kind === "text" ? "text" : input.kind === "media" ? input.mediaType : "template";
  const body =
    input.kind === "text"
      ? input.body
      : input.kind === "media"
        ? (input.caption ?? "")
        : input.preview;
  const media =
    input.kind === "media"
      ? { url: input.url, caption: input.caption ?? null, filename: input.filename ?? null }
      : null;
  const data =
    input.kind === "template"
      ? { template: { name: input.name, language: input.language, params: input.params } }
      : null;

  const [msg] = await tx
    .insert(messages)
    .values({
      conversationId,
      direction: "out",
      author: author.kind,
      authorUserId: author.userId ?? null,
      type,
      body,
      media,
      data,
      replyToWaId: replyTo?.waMessageId ?? null,
    })
    .returning();
  if (!msg) return null;

  let waMessageId: string | null = null;
  let error: { code?: number; title?: string; detail?: string } | null = null;
  try {
    // Número quitado: el chat queda de historial y desde aquí ya no sale nada.
    if (row.channel.status === CHANNEL_ARCHIVED)
      throw new Error(
        "Este número se desconectó de Selichat: el chat queda solo como historial. Escríbele desde el número conectado.",
      );
    if (isMeta(row.channel)) {
      waMessageId = await sendMeta(row.channel, cfg, metaUserId(row.phone), input);
    } else if (isQr(row.channel)) {
      // Por QR no existen las plantillas: se envía su texto ya armado.
      waMessageId = await evolutionFor(cfg).send(
        row.channel.phoneNumberId,
        normalizeRecipient(row.phone),
        input.kind === "media"
          ? input
          : { kind: "text", text: input.kind === "text" ? input.body : input.preview },
        replyTo
          ? { id: replyTo.waMessageId, fromMe: replyTo.direction === "out", text: replyTo.text }
          : undefined,
      );
    } else
      waMessageId = await graphFor(row.channel, cfg).send(
        row.channel.phoneNumberId,
        normalizeRecipient(row.phone),
        toPayload(input),
        replyTo?.waMessageId,
      );
  } catch (e) {
    const g = e as {
      code?: number;
      message?: string;
      windowClosed?: boolean;
      tokenInvalid?: boolean;
    };
    error = {
      code: g.code,
      title: g.windowClosed
        ? "Ventana de 24 h cerrada"
        : g.tokenInvalid
          ? isMeta(row.channel)
            ? "Token de la página inválido"
            : "Token de WhatsApp inválido"
          : isQr(row.channel)
            ? "WhatsApp (QR) no envió el mensaje"
            : "Meta rechazó el mensaje",
      detail: g.message,
    };
    if (g.tokenInvalid)
      await tx
        .update(channels)
        .set({ status: "error", lastError: "Token inválido o vencido" })
        .where(eq(channels.id, row.channel.id));
    // 133010: el número perdió su registro en la API de WhatsApp (p. ej. al conectarlo a
    // otra plataforma). No sale ni entra nada hasta registrarlo de nuevo con su PIN.
    else if (g.code === 133010 && !isMeta(row.channel) && !isQr(row.channel))
      await tx
        .update(channels)
        .set({
          status: "error",
          lastError:
            "Meta dice que el número no está registrado: regístralo de nuevo con su PIN en Integraciones → WhatsApp.",
        })
        .where(eq(channels.id, row.channel.id));
  }

  const now = new Date();
  const [saved] = await tx
    .update(messages)
    .set({ waMessageId, status: error ? "fallido" : "enviado", error, sentAt: now })
    .where(eq(messages.id, msg.id))
    .returning();
  await tx
    .update(conversations)
    .set({ lastMessageAt: now, lastMessagePreview: previewOf(type, body), status: "abierta" })
    .where(eq(conversations.id, conversationId));
  return saved ?? null;
}

/** Tipo de adjunto de Messenger / Instagram (los documentos van como «file»). */
const META_ATTACHMENT = { image: "image", video: "video", audio: "audio", document: "file" };

/**
 * Envía por Messenger / Instagram. No hay plantillas (se manda su texto) y un adjunto no lleva
 * leyenda: el texto sale en un segundo mensaje. Devuelve el id del primero.
 */
async function sendMeta(ch: Channel, cfg: WaConfig, to: string, input: SendInput) {
  const api = metaFor(ch, cfg);
  const page = ch.wabaId;
  if (input.kind !== "media")
    return api.send(page, to, { text: input.kind === "text" ? input.body : input.preview });
  const id = await api.send(page, to, {
    attachment: {
      type: META_ATTACHMENT[input.mediaType],
      payload: { url: input.url, is_reusable: true },
    },
  });
  if (input.caption?.trim()) await api.send(page, to, { text: input.caption });
  return id;
}
