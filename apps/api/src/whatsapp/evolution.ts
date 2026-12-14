/**
 * WhatsApp por QR (no oficial) a través de Evolution API: un servicio aparte mantiene la
 * sesión de WhatsApp de cada número (como WhatsApp Web) y Selichat le habla por HTTP.
 * Cada canal QR es una «instancia» de Evolution; su nombre se guarda en channels.phone_number_id.
 *
 * Aquí viven el cliente HTTP y la conversión del webhook de Evolution al formato interno
 * (el mismo `ParsedWebhook` que produce el webhook de Meta), para que la bandeja, el bot y los
 * pedidos no distingan de dónde vino el mensaje.
 */
import type { MessageMedia } from "@chatea/db/schema";
import type { InboundMessage, ParsedWebhook, StatusUpdate } from "./parse.js";

export const QR_KIND = "whatsapp_qr";

export interface EvolutionConfig {
  url: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export class EvolutionError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

type J = Record<string, unknown>;
const o = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const s = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : "";

/** Estado de la sesión: abierta (conectado), conectando (esperando el QR) o cerrada. */
export type QrState = "conectado" | "conectando" | "desconectado";
const stateOf = (raw: string): QrState =>
  raw === "open" ? "conectado" : raw === "connecting" ? "conectando" : "desconectado";

export type EvolutionSend =
  | { kind: "text"; text: string }
  | {
      kind: "media";
      mediaType: "image" | "video" | "audio" | "document";
      url: string;
      caption?: string;
      filename?: string;
    };

/** Mensaje al que se responde (cita): id de WhatsApp, si lo envió la tienda y su texto. */
export interface EvolutionQuote {
  id: string;
  fromMe: boolean;
  text: string;
}

const jidOf = (number: string) => `${number.replace(/\D/g, "")}@s.whatsapp.net`;

export class Evolution {
  constructor(private cfg: EvolutionConfig) {}

  private async call<T = J>(method: string, path: string, body?: unknown): Promise<T> {
    const f = this.cfg.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.cfg.url.replace(/\/$/, "")}${path}`, {
        method,
        headers: { apikey: this.cfg.apiKey, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new EvolutionError(
        `No se pudo contactar al servicio de WhatsApp por QR: ${(e as Error).message}`,
      );
    }
    const data = (await res.json().catch(() => ({}))) as J;
    if (!res.ok) {
      const r = o(data.response);
      const msg = Array.isArray(r.message) ? r.message.join(" ") : s(r.message) || s(data.message);
      throw new EvolutionError(
        msg || `El servicio de WhatsApp por QR respondió ${res.status}`,
        res.status,
      );
    }
    return data as T;
  }

  /** Crea la instancia con su webhook y devuelve el primer QR (imagen en base64). */
  async createInstance(name: string, webhook: { url: string; secret: string }) {
    const d = await this.call("POST", "/instance/create", {
      instanceName: name,
      integration: "WHATSAPP-BAILEYS",
      qrcode: true,
      // Los grupos no se atienden: solo chats uno a uno.
      groupsIgnore: true,
      webhook: {
        url: webhook.url,
        byEvents: false,
        headers: { "x-selichat-secret": webhook.secret },
        events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE", "QRCODE_UPDATED"],
      },
    });
    return { qr: s(o(d.qrcode).base64) || null };
  }

  /** QR vigente para vincular (o null si ya está conectado). */
  async connect(name: string) {
    const d = await this.call("GET", `/instance/connect/${encodeURIComponent(name)}`);
    return { qr: s(d.base64) || s(o(d.qrcode).base64) || null };
  }

  async state(name: string): Promise<QrState> {
    const d = await this.call("GET", `/instance/connectionState/${encodeURIComponent(name)}`);
    return stateOf(s(o(d.instance).state) || s(d.state));
  }

  /** Cierra la sesión de WhatsApp; la instancia queda para volver a escanear. */
  async logout(name: string) {
    await this.call("DELETE", `/instance/logout/${encodeURIComponent(name)}`);
  }

  /** Cierra la sesión y borra la instancia (al eliminar el canal). Nunca falla. */
  async remove(name: string) {
    const n = encodeURIComponent(name);
    await this.call("DELETE", `/instance/logout/${n}`).catch(() => null);
    await this.call("DELETE", `/instance/delete/${n}`).catch(() => null);
  }

  async send(name: string, to: string, m: EvolutionSend, reply?: EvolutionQuote): Promise<string> {
    const n = encodeURIComponent(name);
    // Citar un mensaje: se manda la clave y el texto, así WhatsApp muestra la cita aunque
    // Evolution ya no tenga ese mensaje guardado.
    const quoted = reply
      ? {
          quoted: {
            key: { id: reply.id, remoteJid: jidOf(to), fromMe: reply.fromMe },
            message: { conversation: reply.text || "…" },
          },
        }
      : {};
    const d =
      m.kind === "text"
        ? await this.call("POST", `/message/sendText/${n}`, { number: to, text: m.text, ...quoted })
        : m.mediaType === "audio"
          ? await this.call("POST", `/message/sendWhatsAppAudio/${n}`, {
              number: to,
              audio: m.url,
              ...quoted,
            })
          : await this.call("POST", `/message/sendMedia/${n}`, {
              number: to,
              mediatype: m.mediaType,
              media: m.url,
              ...(m.caption ? { caption: m.caption } : {}),
              ...(m.filename ? { fileName: m.filename } : {}),
              ...quoted,
            });
    const id = s(o(d.key).id);
    if (!id) throw new EvolutionError("WhatsApp no confirmó el envío del mensaje.");
    return id;
  }

  /** Edita el texto de un mensaje enviado (WhatsApp lo acepta hasta 15 min después). */
  async edit(name: string, to: string, id: string, text: string) {
    await this.call("POST", `/chat/updateMessage/${encodeURIComponent(name)}`, {
      number: to,
      key: { id, remoteJid: jidOf(to), fromMe: true },
      text,
    });
  }

  /** Elimina para todos un mensaje enviado (WhatsApp lo acepta hasta ~2 días después). */
  async deleteForEveryone(name: string, to: string, id: string) {
    await this.call("DELETE", `/chat/deleteMessageForEveryone/${encodeURIComponent(name)}`, {
      id,
      remoteJid: jidOf(to),
      fromMe: true,
    });
  }

  /** «Escribiendo…» durante unos segundos. */
  async typing(name: string, to: string) {
    await this.call("POST", `/chat/sendPresence/${encodeURIComponent(name)}`, {
      number: to,
      presence: "composing",
      delay: 4000,
    });
  }

  /** Archivo de un mensaje recibido (foto, audio, documento) por el id del mensaje. */
  async downloadMedia(name: string, messageId: string) {
    const d = await this.call(
      "POST",
      `/chat/getBase64FromMediaMessage/${encodeURIComponent(name)}`,
      { message: { key: { id: messageId } }, convertToMp4: false },
    );
    const b64 = s(d.base64);
    if (!b64) throw new EvolutionError("El archivo ya no está disponible en WhatsApp.");
    return {
      bytes: Buffer.from(b64, "base64"),
      mimeType: s(d.mimetype) || "application/octet-stream",
    };
  }
}

/** «593991234567@s.whatsapp.net» → «593991234567»; grupos y estados no se atienden. */
function phoneOf(jid: string): string | null {
  if (!/@s\.whatsapp\.net$|@c\.us$/.test(jid)) return null;
  const digits = jid.split("@")[0]?.split(":")[0]?.replace(/\D/g, "") ?? "";
  return digits.length >= 7 ? digits : null;
}

const MEDIA_TYPES: Record<string, string> = {
  imageMessage: "image",
  videoMessage: "video",
  audioMessage: "audio",
  documentMessage: "document",
  stickerMessage: "sticker",
};

type Content = {
  type: string;
  body: string;
  media: MessageMedia | null;
  data: Record<string, unknown> | null;
};

/** Contenido de un mensaje de WhatsApp Web al formato interno (tipo, texto, media, datos). */
function contentOf(message: J, id: string): Content | null {
  // Mensajes temporales o «ver una vez» traen el contenido un nivel más adentro.
  const wrap =
    message.ephemeralMessage ??
    message.viewOnceMessage ??
    message.viewOnceMessageV2 ??
    message.documentWithCaptionMessage;
  const inner = wrap ? o(o(wrap).message) : message;
  if (typeof inner.conversation === "string")
    return { type: "text", body: inner.conversation, media: null, data: null };
  if (inner.extendedTextMessage)
    return { type: "text", body: s(o(inner.extendedTextMessage).text), media: null, data: null };
  for (const [key, type] of Object.entries(MEDIA_TYPES)) {
    if (!inner[key]) continue;
    const m = o(inner[key]);
    const media: MessageMedia = {
      // En canales QR el archivo se pide a Evolution por el id del mensaje.
      waMediaId: id,
      mimeType: s(m.mimetype) || null,
      caption: s(m.caption) || null,
      filename: s(m.fileName) || null,
    };
    return {
      type,
      body: media.caption ?? "",
      media,
      data: type === "audio" ? { voice: Boolean(m.ptt) } : null,
    };
  }
  if (inner.locationMessage || inner.liveLocationMessage) {
    const l = o(inner.locationMessage ?? inner.liveLocationMessage);
    const name = s(l.name);
    const address = s(l.address);
    return {
      type: "location",
      body: [name, address].filter(Boolean).join(" — ") || "📍 Ubicación",
      media: null,
      data: { latitude: l.degreesLatitude, longitude: l.degreesLongitude, name, address },
    };
  }
  if (inner.reactionMessage)
    return {
      type: "reaction",
      body: s(o(inner.reactionMessage).text),
      media: null,
      data: { messageId: s(o(o(inner.reactionMessage).key).id) },
    };
  if (inner.contactMessage)
    return {
      type: "contacts",
      body: s(o(inner.contactMessage).displayName),
      media: null,
      data: null,
    };
  return null;
}

const ACK: Record<string, StatusUpdate["status"]> = {
  SERVER_ACK: "enviado",
  DELIVERY_ACK: "entregado",
  READ: "leido",
  PLAYED: "leido",
  ERROR: "fallido",
};

/** Mensaje que el dueño escribió desde su propio celular (se muestra y pausa al bot). */
export interface OwnMessage extends Content {
  waMessageId: string;
  to: string;
  timestamp: Date;
}

export interface ParsedEvolution {
  /** Evento normalizado: messages.upsert, messages.update, connection.update, qrcode.updated. */
  event: string;
  instance: string;
  parsed: ParsedWebhook;
  own: OwnMessage[];
  /** Cambio de conexión (connection.update). */
  state: QrState | null;
  /** QR nuevo (qrcode.updated). */
  qr: string | null;
}

/**
 * Webhook de Evolution → formato interno. `channelKey` es lo que identifica al canal en
 * `ParsedWebhook` (el nombre de la instancia, guardado en channels.phone_number_id).
 */
export function parseEvolution(payload: unknown, channelKey: string): ParsedEvolution {
  const p = o(payload);
  const event = s(p.event).toLowerCase().replace(/_/g, ".");
  const out: ParsedEvolution = {
    event,
    instance: s(p.instance),
    parsed: { phoneNumberIds: [channelKey], messages: [], statuses: [], templates: [] },
    own: [],
    state: null,
    qr: null,
  };
  const rows = Array.isArray(p.data) ? p.data : [p.data];

  if (event === "connection.update") out.state = stateOf(s(o(p.data).state));
  if (event === "qrcode.updated") out.qr = s(o(o(p.data).qrcode).base64) || null;

  if (event === "messages.upsert")
    for (const row of rows) {
      const d = o(row);
      const key = o(d.key);
      const id = s(key.id);
      const phone = phoneOf(s(key.remoteJid));
      if (!id || !phone) continue;
      const c = contentOf(o(d.message), id);
      if (!c) continue;
      const timestamp = new Date(Number(s(d.messageTimestamp)) * 1000 || Date.now());
      if (key.fromMe) {
        out.own.push({ waMessageId: id, to: phone, timestamp, ...c });
        continue;
      }
      const msg: InboundMessage = {
        waMessageId: id,
        from: phone,
        profileName: s(d.pushName) || null,
        timestamp,
        ...c,
        replyToWaId: s(o(d.contextInfo).stanzaId) || null,
        referral: null,
      };
      out.parsed.messages.push({ ...msg, phoneNumberId: channelKey });
    }

  if (event === "messages.update")
    for (const row of rows) {
      const d = o(row);
      const id = s(d.keyId) || s(o(d.key).id);
      const status = ACK[s(d.status).toUpperCase()];
      if (!id || !status) continue;
      out.parsed.statuses.push({
        phoneNumberId: channelKey,
        waMessageId: id,
        status,
        timestamp: new Date(),
        error: status === "fallido" ? { title: "WhatsApp no entregó el mensaje" } : null,
      });
    }
  return out;
}
