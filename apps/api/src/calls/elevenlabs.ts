/**
 * Llamadas con IA (piloto: retiro en agencia) por medio de un agente de voz de ElevenLabs.
 *
 * - La tienda conecta su cuenta: API key, el agente y el número (Twilio importado en
 *   ElevenLabs). Se guarda cifrado en `integrations` (kind «llamadas_ia»).
 * - «Llamar con IA» inicia la llamada con los datos del pedido como variables del agente y
 *   deja en el historial que se llamó.
 * - Al colgar, ElevenLabs avisa al webhook firmado (HMAC) de la tienda: el resultado que sacó
 *   el agente (retira, más días, no contesta…) queda como una gestión más del retiro.
 * - Con la misma cuenta, la bandeja convierte texto en nota de voz con la voz elegida
 *   («Enviar como audio»); los créditos salen de la cuenta de ElevenLabs de la tienda.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import {
  ADDONS,
  countryByCode,
  decryptSecret,
  encryptSecret,
  FOLLOWUP_RESULT,
  type FollowupResult,
  internationalPhone,
  maskSecret,
} from "@chatea/shared";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { hasAddon } from "../billing/service.js";
import { type AgencyOrder, listAgencyOrders, recordFollowup } from "../orders/agency.js";

const { integrations, organization, orderEvents, tenantSettings, autoCallTenants } = schema;

export const CALLS_KIND = "llamadas_ia";
const API = "https://api.elevenlabs.io";

export interface CallsConfig {
  apiKey: string;
  agentId: string;
  /** Número importado en ElevenLabs (agent_phone_number_id). */
  phoneNumberId: string;
  /** Clave con la que ElevenLabs firma el webhook de fin de llamada. */
  webhookSecret: string;
  /** Voz para las notas de voz de la bandeja («Enviar como audio»). Vacía = sin audios. */
  voiceId: string;
  /** Nombre de la voz, para mostrarlo sin consultar a ElevenLabs. */
  voiceName: string;
  /** Por dónde llama el agente: línea telefónica (Twilio/SIP) o WhatsApp Business. */
  channel: CallChannel;
  /** WhatsApp: ID del número de WhatsApp Business importado en ElevenLabs. */
  waPhoneNumberId: string;
  /** WhatsApp: plantilla aprobada de «permiso de llamada» y su idioma. */
  waTemplate: string;
  waTemplateLang: string;
  /** Llamadas automáticas a los pedidos en agencia. */
  auto: AutoCalls;
}

export type CallChannel = "telefono" | "whatsapp";

/**
 * Llamadas automáticas de retiro: la primera unas horas después de que el pedido llega a la
 * agencia (dentro del horario de llamadas; si cae de noche, al día siguiente a la hora de la
 * siguiente) y otra otro día a esa hora, hasta `max` en total por estadía en la agencia.
 */
export interface AutoCalls {
  enabled: boolean;
  /** Horario en que se puede llamar (HH:MM, hora de la tienda). */
  start: string;
  end: string;
  /** Horas desde la llegada a la agencia hasta la primera llamada. */
  firstDelayH: number;
  /** Hora de las llamadas siguientes (HH:MM). */
  nextAt: string;
  /** Llamadas como máximo por estadía en la agencia (contando las manuales). */
  max: number;
  /** Antes de llamar, avisar por el chat de la tienda (solo con la ventana de 24 h abierta). */
  preNotice: boolean;
  preNoticeText: string;
}

export const DEFAULT_PRE_NOTICE =
  "Hola {nombre} 👋, en unos minutos te llamaremos por WhatsApp desde el número de llamadas de {tienda} para coordinar el retiro de tu pedido en la agencia. ¡Contéstanos por favor! 📞";

export const AUTO_DEFAULTS: AutoCalls = {
  enabled: false,
  start: "09:00",
  end: "19:00",
  firstDelayH: 4,
  nextAt: "11:00",
  max: 2,
  preNotice: true,
  preNoticeText: DEFAULT_PRE_NOTICE,
};

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Ajustes guardados → valores válidos (lo que falte o esté mal, por defecto). */
export function parseAutoCalls(a: Partial<AutoCalls> | undefined): AutoCalls {
  const d = AUTO_DEFAULTS;
  const hm = (v: unknown, def: string) => (typeof v === "string" && HM.test(v) ? v : def);
  const n = (v: unknown, min: number, max: number, def: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
  return {
    enabled: a?.enabled === true,
    start: hm(a?.start, d.start),
    end: hm(a?.end, d.end),
    firstDelayH: n(a?.firstDelayH, 0, 48, d.firstDelayH),
    nextAt: hm(a?.nextAt, d.nextAt),
    max: n(a?.max, 1, 3, d.max),
    preNotice: a?.preNotice !== false,
    preNoticeText: (a?.preNoticeText ?? "").trim().slice(0, 600) || d.preNoticeText,
  };
}

/** Hay todo lo necesario para llamar por el canal elegido. */
const canCall = (c: CallsConfig | null) =>
  Boolean(
    c?.apiKey &&
      c.agentId &&
      (c.channel === "whatsapp" ? c.waPhoneNumberId && c.waTemplate : c.phoneNumberId),
  );

export interface CallsDeps {
  db: Database;
  encryptionKey: string;
  fetchImpl?: typeof fetch;
}

export class CallError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}

export async function loadCallsConfig(
  db: Database,
  tenantId: string,
  encryptionKey: string,
): Promise<CallsConfig | null> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.kind, CALLS_KIND)),
  );
  if (row?.status !== "active") return null;
  try {
    const c = JSON.parse(decryptSecret(row.configEnc, encryptionKey)) as Partial<CallsConfig>;
    return {
      apiKey: c.apiKey ?? "",
      agentId: c.agentId ?? "",
      phoneNumberId: c.phoneNumberId ?? "",
      webhookSecret: c.webhookSecret ?? "",
      voiceId: c.voiceId ?? "",
      voiceName: c.voiceName ?? "",
      channel: c.channel === "whatsapp" ? "whatsapp" : "telefono",
      waPhoneNumberId: c.waPhoneNumberId ?? "",
      waTemplate: c.waTemplate ?? "",
      waTemplateLang: c.waTemplateLang || "es",
      auto: parseAutoCalls(c.auto),
    };
  } catch {
    return null;
  }
}

/** Lo que ve la pantalla (sin la API key ni la clave del webhook). */
export function publicCallsConfig(c: CallsConfig | null) {
  return {
    connected: Boolean(c?.apiKey && c.agentId),
    /** Se puede llamar por el canal elegido. */
    ready: canCall(c),
    channel: c?.channel ?? "telefono",
    waPhoneNumberId: c?.waPhoneNumberId ?? "",
    waTemplate: c?.waTemplate ?? "",
    waTemplateLang: c?.waTemplateLang || "es",
    apiKeyHint: c?.apiKey ? maskSecret(c.apiKey) : null,
    agentId: c?.agentId ?? "",
    phoneNumberId: c?.phoneNumberId ?? "",
    hasWebhookSecret: Boolean(c?.webhookSecret),
    /** Se pueden enviar notas de voz generadas desde la bandeja. */
    voiceReady: Boolean(c?.apiKey && c.voiceId),
    voiceId: c?.voiceId ?? "",
    voiceName: c?.voiceName ?? "",
    auto: c?.auto ?? AUTO_DEFAULTS,
  };
}

/** ¿Hay todo para llamar? (para la tarea de llamadas automáticas). */
export const callsReady = canCall;

export async function saveCallsConfig(
  db: Database,
  tenantId: string,
  encryptionKey: string,
  next: CallsConfig | null,
) {
  await withTenant(db, tenantId, async (tx) => {
    if (!next) {
      await tx.delete(integrations).where(eq(integrations.kind, CALLS_KIND));
      return;
    }
    const values = {
      status: "active",
      configEnc: encryptSecret(JSON.stringify(next), encryptionKey),
    };
    const [row] = await tx
      .select({ id: integrations.id })
      .from(integrations)
      .where(eq(integrations.kind, CALLS_KIND));
    if (row) await tx.update(integrations).set(values).where(eq(integrations.id, row.id));
    else await tx.insert(integrations).values({ kind: CALLS_KIND, ...values });
  });
  // Lista (sin RLS) de tiendas que recorre la tarea de llamadas automáticas.
  if (next?.auto?.enabled)
    await db.insert(autoCallTenants).values({ tenantId }).onConflictDoNothing();
  else await db.delete(autoCallTenants).where(eq(autoCallTenants.tenantId, tenantId));
}

/** Comprueba la API key y el agente contra ElevenLabs (al guardar). */
export async function checkAgent(c: Pick<CallsConfig, "apiKey" | "agentId">, f = fetch) {
  const res = await f(`${API}/v1/convai/agents/${encodeURIComponent(c.agentId)}`, {
    headers: { "xi-api-key": c.apiKey },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) throw new CallError("sin_conexion", "No se pudo conectar con ElevenLabs.", 502);
  if (res.status === 401 || res.status === 403)
    throw new CallError("api_key_invalida", "ElevenLabs rechazó la API key.", 400);
  if (res.status === 404 || res.status === 422)
    throw new CallError(
      "agente_no_existe",
      "Ese agente no existe en tu cuenta de ElevenLabs.",
      400,
    );
  if (!res.ok) throw new CallError("error_elevenlabs", `ElevenLabs respondió ${res.status}.`, 502);
  const body = (await res.json().catch(() => ({}))) as { name?: string };
  return { name: body.name ?? "" };
}

export interface Voice {
  id: string;
  name: string;
  /** cloned, premade, professional, generated… */
  category: string;
  /** Acento / idioma que declara ElevenLabs (si lo trae). */
  accent: string;
}

/** Voces de la cuenta (las propias y clonadas primero). */
export async function listVoices(apiKey: string, f = fetch): Promise<Voice[]> {
  const res = await f(`${API}/v1/voices`, {
    headers: { "xi-api-key": apiKey },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) throw new CallError("sin_conexion", "No se pudo conectar con ElevenLabs.", 502);
  if (res.status === 401 || res.status === 403)
    throw new CallError(
      "api_key_invalida",
      "ElevenLabs rechazó la API key (necesita permiso para Voices).",
      400,
    );
  if (!res.ok) throw new CallError("error_elevenlabs", `ElevenLabs respondió ${res.status}.`, 502);
  const body = (await res.json().catch(() => ({}))) as {
    voices?: {
      voice_id?: string;
      name?: string;
      category?: string;
      labels?: Record<string, string>;
    }[];
  };
  const own = (c: string) => (c === "cloned" || c === "generated" || c === "professional" ? 0 : 1);
  return (body.voices ?? [])
    .filter((v) => v.voice_id && v.name)
    .map((v) => ({
      id: v.voice_id as string,
      name: v.name as string,
      category: v.category ?? "",
      accent: v.labels?.accent ?? v.labels?.language ?? "",
    }))
    .sort((a, b) => own(a.category) - own(b.category) || a.name.localeCompare(b.name));
}

/** Máximo de caracteres por audio (≈ 1 min hablado; cuida los créditos de la tienda). */
export const TTS_MAX_CHARS = 1000;
/** Multilingüe: lee bien el español latino con voces clonadas. */
const TTS_MODEL = "eleven_multilingual_v2";

/** Texto → audio (mp3) con la voz de la tienda. */
export async function textToSpeech(
  c: Pick<CallsConfig, "apiKey" | "voiceId">,
  text: string,
  f = fetch,
): Promise<Buffer> {
  const res = await f(
    `${API}/v1/text-to-speech/${encodeURIComponent(c.voiceId)}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": c.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({ text, model_id: TTS_MODEL, language_code: "es" }),
      signal: AbortSignal.timeout(45_000),
    },
  ).catch(() => null);
  if (!res) throw new CallError("sin_conexion", "No se pudo conectar con ElevenLabs.", 502);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      detail?: { status?: string; message?: string } | string;
    };
    const d = typeof body.detail === "object" ? body.detail : null;
    if (res.status === 401 && d?.status === "quota_exceeded")
      throw new CallError(
        "sin_creditos",
        "Se acabaron los créditos de ElevenLabs de la tienda. Recárgalos en elevenlabs.io.",
        402,
      );
    if (res.status === 401 || res.status === 403)
      throw new CallError("api_key_invalida", "ElevenLabs rechazó la API key.", 400);
    if (res.status === 404 || d?.status === "voice_not_found")
      throw new CallError(
        "voz_no_existe",
        "La voz elegida ya no existe en ElevenLabs. Elige otra en Integraciones → Llamadas y voz IA.",
        400,
      );
    const why = d?.message ?? (typeof body.detail === "string" ? body.detail : "");
    throw new CallError(
      "error_elevenlabs",
      `ElevenLabs no generó el audio${why ? `: ${why}` : ` (${res.status})`}.`,
      502,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100)
    throw new CallError("error_elevenlabs", "ElevenLabs devolvió un audio vacío.", 502);
  return buf;
}

const firstName = (full: string) => full.trim().split(/\s+/)[0] ?? "";

/**
 * Primera frase del agente ({{saludo}} en ElevenLabs). Cambia según la llamada: con contexto
 * de prueba no anuncia el retiro (si no, el agente sigue ese guion e ignora el contexto), y si
 * el cliente es quien llama, lo atiende en vez de preguntar por él.
 */
export function greeting(v: {
  nombre: string;
  tienda: string;
  producto: string;
  agencia: string;
  contacto: string;
  contexto: string;
}) {
  if (v.contacto === "entrante")
    return `Hola, le saluda el asistente de ${v.tienda}. ¿En qué le puedo ayudar?`;
  const hola = v.nombre ? `Hola, ¿hablo con ${v.nombre}?` : "Hola.";
  if (v.contexto && v.contexto !== "ninguno")
    return `${hola} Le saluda el asistente de ${v.tienda}. ¿Tiene un minutito?`;
  return `${hola} Le saluda el asistente de ${v.tienda}. Le llamo porque su pedido de ${v.producto} ya está esperándolo en la agencia ${v.agencia}. ¿Tiene un minutito?`;
}

const withGreeting = <T extends Parameters<typeof greeting>[0]>(v: T) => ({
  ...v,
  saludo: greeting(v),
});

/** Variables que usa el guion del agente ({{nombre}}, {{agencia}}…). */
export function callVariables(o: AgencyOrder, tienda: string, orderId: string, tenantId: string) {
  const money = Number(o.total);
  return withGreeting({
    nombre: firstName(o.name) || "cliente",
    tienda: tienda || "la tienda",
    producto: o.product || "su pedido",
    agencia: [o.agencyName, o.city].filter(Boolean).join(", ") || "Servientrega",
    direccion: o.agencyAddress || "la que le enviamos por WhatsApp",
    horario: o.agencyHours || "el horario de la agencia",
    guia: o.trackingCode ?? "",
    cobro: o.cashOnDelivery
      ? `${Number.isFinite(money) ? money.toFixed(2) : o.total} dólares`
      : "nada, ya está pagado",
    dias_restantes: o.left == null ? "pocos" : String(Math.max(0, o.left)),
    // Para reconocer la llamada cuando avisa el webhook.
    selichat_pedido: orderId,
    selichat_tienda: tenantId,
    // «entrante» cuando el cliente es quien llama o escribe al número de llamadas.
    contacto: "saliente",
    // Indicaciones extra (solo las llamadas de prueba las traen).
    contexto: "ninguno",
  });
}

/** Teléfono en formato E.164 (+593…) para llamar. */
export function callNumber(o: AgencyOrder, country: string | null | undefined) {
  const dial = countryByCode(country)?.dial ?? "593";
  const fromContact = o.contactPhone?.replace(/\D/g, "") ?? "";
  const digits = fromContact.length >= 10 ? fromContact : internationalPhone(dial, o.phone || "");
  return digits ? `+${digits}` : "";
}

/** No se vuelve a llamar al mismo pedido antes de esto (evita dobles clics y repiques). */
const CALL_GAP_MS = 10 * 60_000;

/** Configuración lista para llamar por el canal elegido (o el error que hay que mostrar). */
async function readyCallsConfig(deps: CallsDeps, tenantId: string) {
  if (!(await hasAddon(deps.db, tenantId, "llamadas")))
    throw new CallError(
      "sin_complemento",
      `Activa «${ADDONS.llamadas.name}» ($${ADDONS.llamadas.price}/mes) en Plan y pago para llamar con IA.`,
    );
  const cfg = await loadCallsConfig(deps.db, tenantId, deps.encryptionKey);
  if (!cfg?.apiKey || !cfg.agentId)
    throw new CallError(
      "sin_configurar",
      "Conecta ElevenLabs en Integraciones → Llamadas y voz IA.",
    );
  if (!canCall(cfg))
    throw new CallError(
      "sin_numero",
      cfg.channel === "whatsapp"
        ? "Falta el número de WhatsApp o la plantilla de permiso en Integraciones → Llamadas y voz IA."
        : "Falta el número para llamar: impórtalo en ElevenLabs y pégalo en Integraciones → Llamadas y voz IA.",
    );
  return cfg;
}

/**
 * Pide a ElevenLabs que el agente llame a `to` (E.164) con estas variables.
 * WhatsApp: si el cliente aún no dio permiso, ElevenLabs le envía la plantilla y llama
 * cuando acepta. Teléfono: llamada normal por el número importado (Twilio).
 */
async function placeCall(
  cfg: CallsConfig,
  to: string,
  variables: Record<string, string>,
  fetchImpl?: typeof fetch,
) {
  const f = fetchImpl ?? fetch;
  const clientData = { dynamic_variables: variables };
  const call =
    cfg.channel === "whatsapp"
      ? {
          url: `${API}/v1/convai/whatsapp/outbound-call`,
          body: {
            agent_id: cfg.agentId,
            whatsapp_phone_number_id: cfg.waPhoneNumberId,
            whatsapp_user_id: to.replace(/\D/g, ""),
            whatsapp_call_permission_request_template_name: cfg.waTemplate,
            whatsapp_call_permission_request_template_language_code: cfg.waTemplateLang || "es",
            conversation_initiation_client_data: clientData,
          },
        }
      : {
          url: `${API}/v1/convai/twilio/outbound-call`,
          body: {
            agent_id: cfg.agentId,
            agent_phone_number_id: cfg.phoneNumberId,
            to_number: to,
            conversation_initiation_client_data: clientData,
          },
        };
  const res = await f(call.url, {
    method: "POST",
    headers: { "xi-api-key": cfg.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(call.body),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res) throw new CallError("sin_conexion", "No se pudo conectar con ElevenLabs.", 502);
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    message?: string;
    conversation_id?: string | null;
    callSid?: string | null;
    detail?: unknown;
  };
  if (!res.ok || body.success === false) {
    // ElevenLabs responde el motivo como texto, lista de validación ({msg}) u objeto
    // ({status, message}); si no viene en ninguna forma conocida, se muestra crudo.
    const d = body.detail;
    const detailMsg = Array.isArray(d)
      ? (d as { msg?: string }[])
          .map((x) => x?.msg)
          .filter(Boolean)
          .join("; ")
      : typeof d === "string"
        ? d
        : d && typeof d === "object"
          ? String((d as { message?: unknown }).message ?? JSON.stringify(d))
          : "";
    const raw = JSON.stringify(body);
    const why =
      (typeof body.message === "string" && body.message) ||
      detailMsg ||
      `ElevenLabs respondió ${res.status}${raw && raw !== "{}" ? ` ${raw.slice(0, 300)}` : ""}`;
    throw new CallError("no_llamo", `No se pudo iniciar la llamada: ${why}`, 502);
  }
  return body;
}

/** Entre llamadas de prueba de una tienda (evita repiques y el límite de permisos de Meta). */
const TEST_GAP_MS = 2 * 60_000;

/**
 * Llamada de prueba a un número cualquiera (el del dueño) con un pedido ficticio: prueba el
 * agente, el canal y el permiso de WhatsApp sin tocar pedidos ni clientes reales. El webhook
 * la ignora (no trae un pedido) y el resultado se ve en ElevenLabs.
 */
export async function startTestCall(
  deps: CallsDeps,
  tenantId: string,
  phone: string,
  by: { id: string; name: string },
  now = new Date(),
  /** Indicaciones para esta llamada de prueba (qué simular, qué decir…). */
  contexto = "",
) {
  const cfg = await readyCallsConfig(deps, tenantId);
  const { st, recent } = await withTenant(deps.db, tenantId, async (tx) => {
    const [st] = await tx.select().from(tenantSettings);
    const [recent] = await tx
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.action, "llamadas.prueba"),
          gte(schema.auditLog.createdAt, new Date(now.getTime() - TEST_GAP_MS)),
        ),
      )
      .limit(1);
    return { st, recent };
  });
  if (recent)
    throw new CallError(
      "llamada_reciente",
      "Ya hiciste una llamada de prueba hace menos de 2 minutos. Espera un momento.",
    );
  const dial = countryByCode(st?.country)?.dial ?? "593";
  const digits = internationalPhone(dial, phone);
  if (!digits) throw new CallError("sin_telefono", "Escribe un número de celular válido.", 400);
  const to = `+${digits}`;
  // Nombre con el que está registrado ese número en los contactos de la tienda.
  const [contact] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ name: schema.contacts.name, profileName: schema.contacts.profileName })
      .from(schema.contacts)
      .where(eq(schema.contacts.phone, digits))
      .limit(1),
  );
  const nombre =
    firstName(contact?.name?.trim() || contact?.profileName?.trim() || by.name) || "cliente";
  const [org] = await deps.db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, tenantId));
  const tienda = st?.brandName?.trim() || org?.name || "la tienda";
  const body = await placeCall(
    cfg,
    to,
    withGreeting({
      nombre,
      tienda,
      producto: "su pedido de prueba",
      agencia: "Servientrega Quito Norte",
      direccion: "Avenida Amazonas y Naciones Unidas",
      horario: "de lunes a viernes de 8 a 18 horas",
      guia: "PRUEBA123",
      cobro: "25.00 dólares",
      dias_restantes: "5",
      selichat_pedido: "prueba",
      selichat_tienda: tenantId,
      contacto: "saliente",
      contexto: contexto.trim() || "ninguno",
    }),
    deps.fetchImpl,
  );
  await withTenant(deps.db, tenantId, (tx) =>
    tx.insert(schema.auditLog).values({
      actorUserId: by.id,
      action: "llamadas.prueba",
      data: { to, canal: cfg.channel, conversationId: body.conversation_id ?? null },
    }),
  );
  return { conversationId: body.conversation_id ?? null, to, channel: cfg.channel, nombre };
}

/**
 * Inicia la llamada del agente al cliente de un pedido en agencia y la deja en el historial.
 */
export async function startPickupCall(
  deps: CallsDeps,
  tenantId: string,
  orderId: string,
  by: { id: string; name: string },
  now = new Date(),
  /** «sistema»: llamada automática (la tarea periódica). */
  opts: { source?: "humano" | "sistema" } = {},
) {
  const cfg = await readyCallsConfig(deps, tenantId);
  const byWhatsapp = cfg.channel === "whatsapp";

  const prep = await withTenant(deps.db, tenantId, async (tx) => {
    const [st] = await tx.select().from(tenantSettings);
    const tz = st?.timezone || "America/Guayaquil";
    const list = await listAgencyOrders(tx, now.getTime(), tz);
    const order = list.find((x) => x.id === orderId);
    const [recent] = await tx
      .select({ id: orderEvents.id })
      .from(orderEvents)
      .where(
        and(
          eq(orderEvents.orderId, orderId),
          sql`${orderEvents.payload} ? 'llamada'`,
          gte(orderEvents.createdAt, new Date(now.getTime() - CALL_GAP_MS)),
        ),
      )
      .orderBy(desc(orderEvents.createdAt))
      .limit(1);
    return { st, order, recent };
  });
  if (!prep.order)
    throw new CallError("no_en_agencia", "Solo se llama a pedidos que están en la agencia.", 404);
  if (prep.recent)
    throw new CallError(
      "llamada_reciente",
      "Ya se llamó a este cliente hace menos de 10 minutos. Espera el resultado en el historial.",
    );
  const to = callNumber(prep.order, prep.st?.country);
  if (!to) throw new CallError("sin_telefono", "El pedido no tiene un teléfono válido.", 400);

  const [org] = await deps.db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, tenantId));
  const tienda = prep.st?.brandName?.trim() || org?.name || "";
  const body = await placeCall(
    cfg,
    to,
    callVariables(prep.order, tienda, orderId, tenantId),
    deps.fetchImpl,
  );

  await withTenant(deps.db, tenantId, async (tx) => {
    const [o] = await tx
      .select({ stage: schema.orders.stage })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId));
    await tx.insert(orderEvents).values({
      orderId,
      source: opts.source ?? "humano",
      stage: o?.stage ?? "en_oficina",
      message: byWhatsapp
        ? `${by.name || "Equipo"} · Llamada con IA por WhatsApp al ${to} (si no ha dado permiso, primero le llega la solicitud).`
        : `${by.name || "Equipo"} · Llamada con IA iniciada al ${to}.`,
      payload: {
        llamada: {
          estado: "iniciada",
          conversationId: body.conversation_id ?? null,
          callSid: body.callSid ?? null,
          to,
          canal: byWhatsapp ? "whatsapp" : "telefono",
          ...(opts.source === "sistema" ? { automatica: true } : {}),
        },
        by: by.id,
        byName: by.name,
      },
    });
  });
  return { conversationId: body.conversation_id ?? null, to, channel: cfg.channel };
}

/**
 * Datos para una conversación que empieza el cliente (llama o escribe al número de llamadas):
 * ElevenLabs los pide al webhook de inicio con el número de quien llama. Si tiene un pedido en
 * la agencia, el agente lo atiende con esos datos; si no, con datos generales (sin pedido, el
 * resultado no se anota en ninguno).
 */
export async function inboundCallVariables(
  deps: Pick<CallsDeps, "db">,
  tenantId: string,
  callerId: string,
  now = new Date(),
) {
  const caller = callerId.replace(/\D/g, "");
  const { st, order } = await withTenant(deps.db, tenantId, async (tx) => {
    const [st] = await tx.select().from(tenantSettings);
    const tz = st?.timezone || "America/Guayaquil";
    const list = caller.length >= 9 ? await listAgencyOrders(tx, now.getTime(), tz) : [];
    // Mismo número: se comparan los últimos 9 dígitos (con o sin código de país).
    const tail = caller.slice(-9);
    const order = list
      .filter((o) => callNumber(o, st?.country).replace(/\D/g, "").endsWith(tail))
      .sort((a, b) => (b.arrivedAt ?? "").localeCompare(a.arrivedAt ?? ""))[0];
    return { st, order };
  });
  const [org] = await deps.db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, tenantId));
  const tienda = st?.brandName?.trim() || org?.name || "";
  if (order)
    return withGreeting({
      ...callVariables(order, tienda, order.id, tenantId),
      contacto: "entrante",
    });
  return withGreeting({
    nombre: "",
    tienda: tienda || "la tienda",
    producto: "su pedido",
    agencia: "la agencia",
    direccion: "la que le enviamos por WhatsApp",
    horario: "el horario de la agencia",
    guia: "",
    cobro: "lo que indica su pedido",
    dias_restantes: "pocos",
    selichat_pedido: "",
    selichat_tienda: tenantId,
    contacto: "entrante",
    contexto: "ninguno",
  });
}

/**
 * Firma del webhook de ElevenLabs: «t=<segundos>,v0=<hex>», HMAC-SHA256 de «t.cuerpo» con la
 * clave del webhook (igual que su SDK). Rechaza firmas de hace más de 30 minutos.
 */
export function verifyCallSignature(
  raw: Buffer,
  header: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",");
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  const v0 = parts.find((p) => p.startsWith("v0="));
  if (!t || !v0 || !/^\d+$/.test(t)) return false;
  if (Number(t) * 1000 < now - 30 * 60_000) return false;
  const digest = `v0=${createHmac("sha256", secret).update(`${t}.`).update(raw).digest("hex")}`;
  const a = Buffer.from(v0);
  const b = Buffer.from(digest);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Firma para pruebas (mismo formato que ElevenLabs). */
export function signCallWebhook(raw: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v0=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
}

export interface CallWebhookEvent {
  type?: string;
  data?: {
    conversation_id?: string;
    status?: string;
    failure_reason?: string;
    transcript?: { role?: string; message?: string | null }[];
    metadata?: { call_duration_secs?: number };
    analysis?: {
      transcript_summary?: string;
      data_collection_results?: Record<string, { value?: unknown } | undefined>;
    };
    conversation_initiation_client_data?: { dynamic_variables?: Record<string, unknown> };
  };
}

const AI_BY = { id: "ia", name: "IA (llamada)" };
const RESULTS = Object.keys(FOLLOWUP_RESULT) as FollowupResult[];

const collected = (e: CallWebhookEvent, key: string) => {
  const v = e.data?.analysis?.data_collection_results?.[key]?.value;
  return typeof v === "string" ? v.trim() : "";
};

/** Resultado de la llamada a partir de lo que sacó el agente (y si el cliente habló). */
/** Problemas que detecta el agente en la llamada y que debe revisar una persona. */
export const CALL_PROBLEMS = {
  no_hizo_pedido: "Dice que no hizo ese pedido",
  no_lo_quiere: "Ya no lo quiere",
  agencia_cerrada: "La agencia estaba cerrada o no le entregaron",
  otro: "Otro problema",
} as const;
export type CallProblem = keyof typeof CALL_PROBLEMS;

/** Problema que anotó el agente (dato «alerta»); null si no hubo. */
export function callProblem(e: CallWebhookEvent): CallProblem | null {
  const v = collected(e, "alerta").toLowerCase();
  return v in CALL_PROBLEMS ? (v as CallProblem) : null;
}

export function callOutcome(e: CallWebhookEvent): {
  result: FollowupResult;
  promisedFor: string | null;
  note: string;
} {
  if (e.type === "call_initiation_failure") {
    const why = e.data?.failure_reason;
    return {
      result: "no_contesta",
      promisedFor: null,
      note:
        why === "busy" ? "Ocupado." : why === "no-answer" ? "No contestó." : "No entró la llamada.",
    };
  }
  const spoke = (e.data?.transcript ?? []).some((t) => t.role === "user" && t.message?.trim());
  // WhatsApp: el cliente rechazó la solicitud de permiso para llamarlo.
  if (!spoke && /declined the call permission/i.test(JSON.stringify(e.data ?? {})))
    return { result: "no_contesta", promisedFor: null, note: "No aceptó la llamada por WhatsApp." };
  const picked = collected(e, "resultado") as FollowupResult;
  const result: FollowupResult = !spoke
    ? "no_contesta"
    : RESULTS.includes(picked) && picked !== "mensaje_enviado"
      ? picked
      : "no_contesta";
  const day = collected(e, "fecha_retiro");
  const promisedFor =
    (result === "retira" || result === "mas_dias") && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  const note = (collected(e, "nota") || (spoke ? "" : "No contestó.")).slice(0, 300);
  return { result, promisedFor, note };
}

/** Pedido al que pertenece la llamada (variable que mandó Selichat al iniciarla). */
export const callOrderId = (e: CallWebhookEvent) => {
  const v = e.data?.conversation_initiation_client_data?.dynamic_variables?.selichat_pedido;
  return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
};

/**
 * Registra el final de una llamada (una sola vez por conversación) como gestión del retiro.
 * Devuelve el pedido y si quedó «ya retiró» (para el aviso por Telegram).
 */
export async function recordCallResult(tx: Tx, e: CallWebhookEvent, now = new Date()) {
  if (e.type !== "post_call_transcription" && e.type !== "call_initiation_failure") return null;
  const orderId = callOrderId(e);
  if (!orderId) return null;
  const conversationId = e.data?.conversation_id ?? "";
  if (conversationId) {
    const [done] = await tx
      .select({ id: orderEvents.id })
      .from(orderEvents)
      .where(
        and(
          eq(orderEvents.orderId, orderId),
          sql`${orderEvents.payload} ? 'seguimiento'`,
          sql`${orderEvents.payload}->'llamada'->>'conversationId' = ${conversationId}`,
        ),
      )
      .limit(1);
    if (done) return null;
  }
  const outcome = callOutcome(e);
  const problem = outcome.result === "no_contesta" ? null : callProblem(e);
  // «Ya no lo quiere» también deja ese estado (no se le sigue llamando).
  const result: FollowupResult = problem === "no_lo_quiere" ? "no_quiere" : outcome.result;
  const { promisedFor } = outcome;
  const note = problem
    ? `⚠️ ${CALL_PROBLEMS[problem]}${outcome.note ? `: ${outcome.note}` : ""}`.slice(0, 300)
    : outcome.note;
  const transcript = (e.data?.transcript ?? [])
    .filter((t) => t.message?.trim())
    .map((t) => `${t.role === "agent" ? "IA" : "Cliente"}: ${t.message?.trim()}`)
    .join("\n")
    .slice(0, 6000);
  const r = await recordFollowup(
    tx,
    orderId,
    { channel: "llamada", result, note, promisedFor, nextAt: null },
    AI_BY,
    now,
    {
      source: "ia",
      extra: {
        llamada: {
          estado: e.type === "call_initiation_failure" ? "fallida" : "terminada",
          conversationId: conversationId || null,
          duracion: e.data?.metadata?.call_duration_secs ?? null,
          resumen: e.data?.analysis?.transcript_summary ?? null,
          transcripcion: transcript || null,
          ...(problem ? { alerta: problem } : {}),
        },
      },
    },
  );
  return r ? { ...r, problem, note } : null;
}
