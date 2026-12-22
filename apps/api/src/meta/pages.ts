/**
 * Messenger e Instagram (Messenger Platform): páginas de Facebook, su Instagram vinculado,
 * envío de mensajes y lectura del webhook. Un canal por página (kind "messenger") y uno por
 * cuenta de Instagram (kind "instagram"); los dos envían con el token de la página.
 * Docs: developers.facebook.com/docs/messenger-platform
 */
import { createHash } from "node:crypto";
import type { AdReferral, MessageMedia } from "@chatea/db/schema";
import { META_PREFIX, type MetaNetwork } from "@chatea/shared";
import type { InboundMessage, ParsedWebhook, StatusUpdate } from "../whatsapp/parse.js";

export const MESSENGER_KIND = "messenger";
export const INSTAGRAM_KIND = "instagram";
export const META_KINDS = [MESSENGER_KIND, INSTAGRAM_KIND] as const;

/** ¿Canal de Messenger o Instagram? */
export const isMetaKind = (kind: string): kind is MetaNetwork =>
  kind === MESSENGER_KIND || kind === INSTAGRAM_KIND;

/** Campos del webhook de la página (Messenger) y de Instagram. */
export const PAGE_FIELDS = [
  "messages",
  "messaging_postbacks",
  "messaging_referrals",
  "message_echoes",
  "message_deliveries",
  "message_reads",
];
export const INSTAGRAM_FIELDS = [
  "messages",
  "messaging_postbacks",
  "messaging_seen",
  "messaging_referral",
];

export class MetaError extends Error {
  constructor(
    public status: number,
    public code: number | undefined,
    message: string,
    public subcode?: number,
  ) {
    super(message);
  }
  /** 190 = token inválido o vencido. */
  get tokenInvalid() {
    return this.code === 190 || this.status === 401;
  }
  /** Fuera de la ventana de 24 h (Messenger 2018278; Instagram 2534022). */
  get windowClosed() {
    return this.subcode === 2018278 || this.subcode === 2534022;
  }
}

export interface MetaPage {
  id: string;
  name: string;
  accessToken: string;
  tasks: string[];
  instagram: { id: string; username: string; name: string } | null;
}

type J = Record<string, unknown>;
const o = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const s = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const PAGE_QUERY = "id,name,access_token,tasks,instagram_business_account{id,username,name}";

function toPage(x: unknown): MetaPage {
  const p = o(x);
  const ig = o(p.instagram_business_account);
  return {
    id: s(p.id),
    name: s(p.name),
    accessToken: s(p.access_token),
    tasks: arr(p.tasks).map(s),
    instagram: s(ig.id) ? { id: s(ig.id), username: s(ig.username), name: s(ig.name) } : null,
  };
}

export class MetaPages {
  private base: string;
  private f: typeof fetch;
  constructor(
    private opts: {
      accessToken: string;
      version: string;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
    },
  ) {
    this.base = `${opts.baseUrl ?? "https://graph.facebook.com"}/${opts.version}`;
    this.f = opts.fetchImpl ?? fetch;
  }

  private async call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const res = await this.f(`${this.base}/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token ?? this.opts.accessToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    }).catch((e: Error) => {
      throw new MetaError(0, undefined, `Meta no respondió: ${e.name}`);
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; error_subcode?: number };
    };
    if (!res.ok || data.error)
      throw new MetaError(
        res.status,
        data.error?.code,
        data.error?.message ?? `HTTP ${res.status}`,
        data.error?.error_subcode,
      );
    return data as T;
  }

  /** Con el token del usuario: sus páginas (con token de página) y el Instagram vinculado. */
  async pages(): Promise<MetaPage[]> {
    const r = await this.call<{ data: unknown }>(
      "GET",
      `me/accounts?fields=${PAGE_QUERY}&limit=100`,
    );
    return arr(r.data).map(toPage);
  }

  /** Una página por id (respaldo cuando `me/accounts` no la lista, p. ej. usuario del sistema). */
  async page(pageId: string): Promise<MetaPage> {
    return toPage(
      await this.call<unknown>("GET", `${encodeURIComponent(pageId)}?fields=${PAGE_QUERY}`),
    );
  }

  /**
   * «Conectar con Facebook»: cambia el código del popup por el token de la tienda.
   * Meta exige el App Secret en la consulta; nunca se registra en logs.
   */
  async exchangeCode(appId: string, appSecret: string, code: string): Promise<string> {
    const q = new URLSearchParams({ client_id: appId, client_secret: appSecret, code });
    const r = await this.call<{ access_token?: string }>("GET", `oauth/access_token?${q}`);
    if (!r.access_token) throw new MetaError(200, undefined, "Meta no devolvió el token");
    return r.access_token;
  }

  /** Con un token de app: de qué app es el token y a qué páginas / cuentas da acceso. */
  async debugToken(inputToken: string) {
    const r = await this.call<{
      data?: {
        is_valid?: boolean;
        app_id?: string;
        granular_scopes?: { scope: string; target_ids?: string[] }[];
      };
    }>("GET", `debug_token?input_token=${encodeURIComponent(inputToken)}`);
    return r.data ?? {};
  }

  /** Quita la app de la página (al desconectarla de Selichat). */
  unsubscribePage(pageId: string, pageToken: string) {
    return this.call<{ success: boolean }>(
      "DELETE",
      `${pageId}/subscribed_apps`,
      undefined,
      pageToken,
    );
  }

  /** App dueña del token (para configurar su webhook). */
  tokenApp() {
    return this.call<{ id: string; name?: string }>("GET", "app");
  }

  /**
   * Token de usuario de corta duración → de 60 días. Los tokens de página que salen de él no
   * vencen. Un token de usuario del sistema ya es permanente: si Meta no lo canjea, se usa igual.
   */
  async longLived(appId: string, appSecret: string): Promise<string> {
    const q = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: this.opts.accessToken,
    });
    const r = await this.call<{ access_token?: string }>("GET", `oauth/access_token?${q}`).catch(
      () => null,
    );
    return r?.access_token || this.opts.accessToken;
  }

  /** Con el token de la página: instala la app en la página y suscribe sus campos. */
  subscribePage(pageId: string, pageToken: string) {
    return this.call<{ success: boolean }>(
      "POST",
      `${pageId}/subscribed_apps`,
      { subscribed_fields: PAGE_FIELDS.join(",") },
      pageToken,
    );
  }

  /** Con un token de app (APP_ID|APP_SECRET): webhook de la app para «page» o «instagram». */
  subscribeAppWebhook(
    appId: string,
    appToken: string,
    object: "page" | "instagram",
    callbackUrl: string,
    verifyToken: string,
  ) {
    return this.call<{ success: boolean }>(
      "POST",
      `${appId}/subscriptions`,
      {
        object,
        callback_url: callbackUrl,
        verify_token: verifyToken,
        fields: (object === "page" ? PAGE_FIELDS : INSTAGRAM_FIELDS).join(","),
      },
      appToken,
    );
  }

  /** Envía un mensaje (Messenger o Instagram) desde la página. Devuelve el id del mensaje. */
  async send(pageId: string, recipientId: string, message: J): Promise<string> {
    const r = await this.call<{ message_id?: string }>("POST", `${pageId}/messages`, {
      recipient: { id: recipientId },
      messaging_type: "RESPONSE",
      message,
    });
    if (!r.message_id) throw new MetaError(200, undefined, "Meta no devolvió id de mensaje");
    return r.message_id;
  }

  /** «Escribiendo…» o «visto» en el chat del cliente. */
  senderAction(pageId: string, recipientId: string, action: "typing_on" | "mark_seen") {
    return this.call("POST", `${pageId}/messages`, {
      recipient: { id: recipientId },
      sender_action: action,
    });
  }

  /** Nombre del cliente (Messenger: nombre y apellido; Instagram: nombre o @usuario). */
  async profile(userId: string, network: MetaNetwork): Promise<string | null> {
    const fields = network === "instagram" ? "name,username" : "first_name,last_name";
    const p = await this.call<J>("GET", `${userId}?fields=${fields}`);
    const name =
      network === "instagram"
        ? s(p.name) || (s(p.username) ? `@${s(p.username)}` : "")
        : [s(p.first_name), s(p.last_name)].filter(Boolean).join(" ");
    return name.trim() || null;
  }
}

/** Archivo recibido: Meta manda un enlace (vence con el tiempo); su id es la huella del enlace. */
export const mediaKey = (url: string) =>
  `m${createHash("sha256").update(url).digest("hex").slice(0, 40)}`;

/** Solo se descargan archivos de los servidores de Meta (el enlace llega por el webhook). */
export function isMetaCdn(url: string) {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|facebook\.com)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

/** Descarga un archivo recibido por Messenger / Instagram (el enlace ya viene firmado). */
export async function downloadMetaMedia(url: string, fetchImpl: typeof fetch = fetch) {
  if (!isMetaCdn(url)) throw new MetaError(0, undefined, "Enlace de archivo inválido");
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) }).catch((e: Error) => {
    throw new MetaError(0, undefined, `Meta no respondió: ${e.name}`);
  });
  if (!res.ok) throw new MetaError(res.status, undefined, "No se pudo descargar el archivo");
  return {
    bytes: Buffer.from(await res.arrayBuffer()),
    mimeType: res.headers.get("content-type") ?? "application/octet-stream",
  };
}

/** Mensaje propio de la página (eco): lo envió Selichat, otra app o alguien desde Business Suite. */
export interface MetaEcho {
  phoneNumberId: string;
  waMessageId: string;
  /** Contacto (fb:PSID / ig:IGSID). */
  to: string;
  appId: string | null;
  timestamp: Date;
  type: string;
  body: string;
  media: MessageMedia | null;
  data: Record<string, unknown> | null;
}

export interface ParsedMeta extends ParsedWebhook {
  network: MetaNetwork;
  echoes: MetaEcho[];
  /** Messenger «leído hasta»: todo lo enviado al contacto antes de watermark. */
  reads: { phoneNumberId: string; contact: string; watermark: Date }[];
}

const ATTACHMENT_TYPE: Record<string, string> = {
  image: "image",
  video: "video",
  audio: "audio",
  file: "document",
  reel: "video",
  ig_reel: "video",
};

function attachment(att: J): { type: string; media: MessageMedia | null; body: string } {
  const type = s(att.type);
  const payload = o(att.payload);
  const url = s(payload.url);
  const t = ATTACHMENT_TYPE[type];
  if (!t || !url) return { type: "unsupported", media: null, body: s(payload.title) };
  return {
    type: payload.sticker_id ? "sticker" : t,
    media: { waMediaId: mediaKey(url), url, mimeType: null, caption: null, filename: null },
    body: "",
  };
}

/** Anuncio de clic a Messenger / Instagram. */
function referralOf(r: J): AdReferral | null {
  if (!Object.keys(r).length) return null;
  const ad = o(r.ads_context_data);
  const id = s(r.ad_id);
  if (!id && s(r.source) !== "ADS") return null;
  return {
    sourceType: "ad",
    sourceId: id || undefined,
    headline: s(ad.ad_title) || undefined,
    imageUrl: s(ad.photo_url) || undefined,
    videoUrl: s(ad.video_url) || undefined,
    sourceUrl: s(ad.post_id) ? `https://www.facebook.com/${s(ad.post_id)}` : undefined,
  };
}

/** Texto o el primer adjunto (varias fotos llegan como varios adjuntos). */
function content(msg: J): { type: string; body: string; media: MessageMedia | null } {
  const atts = arr(msg.attachments).map(o);
  const text = s(msg.text);
  if (!atts.length) return { type: text ? "text" : "unsupported", body: text, media: null };
  const first = attachment(atts[0] ?? {});
  return { ...first, body: text || first.body };
}

const status = (owner: string, mid: string, st: StatusUpdate["status"], at: Date) => ({
  phoneNumberId: owner,
  waMessageId: mid,
  status: st,
  timestamp: at,
  error: null,
});

/**
 * Webhook de Meta (object «page» o «instagram») → el mismo formato interno que WhatsApp.
 * Cada entrada trae el id de la página o de la cuenta de Instagram (= phoneNumberId del canal).
 */
export function parseMetaWebhook(payload: unknown): ParsedMeta {
  const p = o(payload);
  const network: MetaNetwork = s(p.object) === "instagram" ? "instagram" : "messenger";
  const prefix = META_PREFIX[network];
  const out: ParsedMeta = {
    network,
    phoneNumberIds: [],
    messages: [],
    statuses: [],
    templates: [],
    echoes: [],
    reads: [],
  };
  for (const e of arr(p.entry).map(o)) {
    const owner = s(e.id);
    if (!owner) continue;
    out.phoneNumberIds.push(owner);
    for (const ev of arr(e.messaging).map(o)) {
      const sender = s(o(ev.sender).id);
      const recipient = s(o(ev.recipient).id);
      const at = new Date(Number(ev.timestamp) || Date.now());
      const msg = o(ev.message);

      // Entregado (Messenger) y leído (Messenger por «watermark», Instagram por mensaje).
      for (const mid of arr(o(ev.delivery).mids).map(s).filter(Boolean))
        out.statuses.push(status(owner, mid, "entregado", at));
      const read = o(ev.read);
      if (s(read.mid)) out.statuses.push(status(owner, s(read.mid), "leido", at));
      else if (read.watermark && sender)
        out.reads.push({
          phoneNumberId: owner,
          contact: prefix + sender,
          watermark: new Date(Number(read.watermark)),
        });

      const mid = s(msg.mid);
      if (msg.is_deleted) continue;
      // Eco: lo envió la página (Selichat, otra app o un humano desde Business Suite / la app).
      if (mid && (msg.is_echo === true || sender === owner)) {
        out.echoes.push({
          phoneNumberId: owner,
          waMessageId: mid,
          to: prefix + recipient,
          appId: s(msg.app_id) || null,
          timestamp: at,
          data: null,
          ...content(msg),
        });
        continue;
      }
      if (!sender || sender === owner) continue;
      const postback = o(ev.postback);
      if (!mid && !s(postback.title)) continue;
      const referral = referralOf(o(ev.referral ?? msg.referral ?? postback.referral));
      const c = mid ? content(msg) : { type: "text", body: s(postback.title), media: null };
      const m: InboundMessage & { phoneNumberId: string } = {
        phoneNumberId: owner,
        // Botón (postback): no trae id de mensaje; se arma uno estable para deduplicar.
        waMessageId: mid || `pb.${owner}.${sender}.${Number(ev.timestamp) || 0}`,
        from: prefix + sender,
        profileName: null,
        timestamp: at,
        type: c.type,
        body: c.body,
        media: c.media,
        data: mid ? null : { postback: s(postback.payload) },
        replyToWaId: s(o(msg.reply_to).mid) || null,
        referral,
      };
      out.messages.push(m);
    }
  }
  return out;
}
