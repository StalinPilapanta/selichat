/**
 * Llamadas y voz con IA: conexión con ElevenLabs (Integraciones → Llamadas y voz IA), «Llamar
 * con IA» en un pedido en agencia, el webhook firmado que trae el resultado de cada llamada y
 * «Enviar como audio» en la bandeja (texto → nota de voz con la voz de la tienda).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { type Database, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { callStats } from "../calls/auto.js";
import {
  AUTO_DEFAULTS,
  CALL_PROBLEMS,
  CallError,
  type CallsConfig,
  type CallWebhookEvent,
  checkAgent,
  inboundCallVariables,
  listVoices,
  loadCallsConfig,
  parseAutoCalls,
  publicCallsConfig,
  recordCallResult,
  saveCallsConfig,
  startPickupCall,
  startTestCall,
  TTS_MAX_CHARS,
  textToSpeech,
  verifyCallSignature,
} from "../calls/elevenlabs.js";
import { toVoiceNote, VoiceError } from "../media/voice.js";
import { requireTenant } from "../plugins/tenant.js";
import { saveUpload } from "./uploads.js";

const { user } = schema;

const configBody = z.object({
  /** Vacío = se mantiene la guardada. */
  apiKey: z.string().trim().max(200).optional(),
  /** Vacío = sin llamadas (solo notas de voz). */
  agentId: z.string().trim().max(100).default(""),
  phoneNumberId: z.string().trim().max(100).default(""),
  /** Vacío = se mantiene la guardada. */
  webhookSecret: z.string().trim().max(300).optional(),
  /** Voz para «Enviar como audio». Vacío = sin notas de voz. */
  voiceId: z.string().trim().max(100).default(""),
  /** Por dónde llama el agente. */
  channel: z.enum(["telefono", "whatsapp"]).default("telefono"),
  /** WhatsApp: número importado en ElevenLabs y plantilla aprobada de permiso de llamada. */
  waPhoneNumberId: z.string().trim().max(100).default(""),
  waTemplate: z
    .string()
    .trim()
    .max(512)
    .regex(/^[a-z0-9_]*$/, "Solo minúsculas, números y _ (como en WhatsApp Manager).")
    .default(""),
  waTemplateLang: z
    .string()
    .trim()
    .regex(/^[a-z]{2}(_[A-Z]{2})?$/)
    .default("es"),
  /** Llamadas automáticas de retiro. Sin enviar = se mantienen las guardadas. */
  auto: z
    .object({
      enabled: z.boolean(),
      start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      firstDelayH: z.number().int().min(0).max(48),
      nextAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      max: z.number().int().min(1).max(3),
      preNotice: z.boolean(),
      preNoticeText: z.string().trim().max(600).default(""),
    })
    .optional(),
});

const statsQuery = z.object({ days: z.coerce.number().int().min(1).max(180).default(30) });

const voicesBody = z.object({
  /** La que se está pegando (aún sin guardar); vacía = la guardada. */
  apiKey: z.string().trim().max(200).optional(),
});

const ttsBody = z.object({ text: z.string().trim().min(1).max(TTS_MAX_CHARS) });

const testCallBody = z.object({
  phone: z.string().trim().min(7).max(20),
  /** Contexto de la llamada de prueba (qué simular, qué decir). */
  contexto: z.string().trim().max(1500).default(""),
});

const isUuid = (v: string) => z.uuid().safeParse(v).success;

export async function callsRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    encryptionKey: string;
    /** URL pública de Selichat (webhook a configurar en ElevenLabs y archivos de audio). */
    publicBaseUrl: string;
    /** Carpeta de archivos subidos (ahí quedan las notas de voz generadas). */
    uploadDir: string;
    fetchImpl?: typeof fetch;
    /** Aviso por Telegram cuando la llamada detecta un problema para revisar. */
    onProblem?: (e: {
      tenantId: string;
      orderId: string;
      problema: string;
      nota: string;
    }) => Promise<unknown>;
    /** Aviso por Telegram cuando la llamada deja «ya retiró». */
    onPickup?: (e: {
      tenantId: string;
      orderId: string;
      kind: "retirado";
      source: "ia";
    }) => Promise<unknown>;
  },
) {
  const { auth, db, encryptionKey } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);
  // Clave propia del webhook de inicio: sale de la clave de cifrado del servidor y la tienda
  // (no se guarda; la del webhook de fin de llamada la genera ElevenLabs y no se ve después).
  const initKeyOf = (tenantId: string) =>
    createHmac("sha256", encryptionKey)
      .update(`elevenlabs-inicio:${tenantId}`)
      .digest("hex")
      .slice(0, 40);
  const webhookUrlOf = (tenantId: string) =>
    `${opts.publicBaseUrl}/api/webhooks/elevenlabs/${tenantId}`;
  const urls = (tenantId: string) => ({
    webhookUrl: webhookUrlOf(tenantId),
    /** Webhook de inicio (cuando el cliente llama o escribe al número de llamadas). */
    initWebhookUrl: `${webhookUrlOf(tenantId)}/inicio`,
    /** Clave de la cabecera x-selichat-key de ese webhook (la ven solo los admins). */
    initWebhookKey: initKeyOf(tenantId),
  });

  app.get("/api/integrations/llamadas", { preHandler: admins }, async (req) => {
    const c = await loadCallsConfig(db, req.ctx.tenantId, encryptionKey);
    return { ...publicCallsConfig(c), ...urls(req.ctx.tenantId) };
  });

  /** Resultados de las llamadas (cuántos contestan y cuántos retiran después). */
  app.get("/api/calls/stats", { preHandler: anyMember }, async (req, reply) => {
    const q = statsQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "datos_invalidos" });
    return withTenant(db, req.ctx.tenantId, (tx) => callStats(tx, q.data.days));
  });

  /** Para los botones: ¿se puede llamar desde esta tienda? (cualquier miembro). */
  app.get("/api/calls/status", { preHandler: anyMember }, async (req) => {
    const c = publicCallsConfig(await loadCallsConfig(db, req.ctx.tenantId, encryptionKey));
    return { ready: c.ready, voice: c.voiceReady };
  });

  /** Voces de la cuenta de ElevenLabs, para elegir la de las notas de voz. */
  app.post("/api/integrations/llamadas/voices", { preHandler: admins }, async (req, reply) => {
    const body = voicesBody.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
    const apiKey =
      body.data.apiKey || (await loadCallsConfig(db, req.ctx.tenantId, encryptionKey))?.apiKey;
    if (!apiKey)
      return reply
        .code(400)
        .send({ error: "falta_api_key", message: "Pega la API key de ElevenLabs." });
    try {
      return { voices: await listVoices(apiKey, opts.fetchImpl) };
    } catch (e) {
      if (e instanceof CallError)
        return reply.code(e.status).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  /**
   * «Enviar como audio»: convierte el texto en nota de voz con la voz de la tienda y la deja
   * lista para enviar (la bandeja la muestra antes y la manda como cualquier adjunto).
   */
  const uploadRoot = resolve(opts.uploadDir);
  app.post("/api/voice/tts", { preHandler: anyMember }, async (req, reply) => {
    const body = ttsBody.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        message: `Escribe un texto de hasta ${TTS_MAX_CHARS} caracteres.`,
      });
    const cfg = await loadCallsConfig(db, req.ctx.tenantId, encryptionKey);
    if (!cfg?.apiKey || !cfg.voiceId)
      return reply.code(409).send({
        error: "voz_sin_configurar",
        message: "Elige una voz en Integraciones → Llamadas y voz IA.",
      });
    let ogg: Buffer;
    try {
      ogg = await toVoiceNote(await textToSpeech(cfg, body.data.text, opts.fetchImpl));
    } catch (e) {
      if (e instanceof CallError)
        return reply.code(e.status).send({ error: e.code, message: e.message });
      if (e instanceof VoiceError) {
        req.log.warn({ err: e.message }, "no se pudo convertir el audio de ElevenLabs");
        return reply.code(503).send({ error: e.code, message: e.message.split(". ")[0] });
      }
      throw e;
    }
    const url = await saveUpload(uploadRoot, opts.publicBaseUrl, req.ctx.tenantId, ogg, "ogg");
    await withTenant(db, req.ctx.tenantId, (tx) =>
      tx.insert(schema.auditLog).values({
        actorUserId: req.ctx.userId,
        action: "voz.generar",
        data: { caracteres: body.data.text.length, voz: cfg.voiceName || cfg.voiceId },
      }),
    );
    return { url, kind: "audio", bytes: ogg.length, voiceName: cfg.voiceName };
  });

  app.put("/api/integrations/llamadas", { preHandler: admins }, async (req, reply) => {
    const body = configBody.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const prev = await loadCallsConfig(db, req.ctx.tenantId, encryptionKey);
    const next: CallsConfig = {
      apiKey: body.data.apiKey || prev?.apiKey || "",
      agentId: body.data.agentId,
      phoneNumberId: body.data.phoneNumberId,
      webhookSecret: body.data.webhookSecret || prev?.webhookSecret || "",
      voiceId: body.data.voiceId,
      voiceName: "",
      channel: body.data.channel,
      waPhoneNumberId: body.data.waPhoneNumberId,
      waTemplate: body.data.waTemplate,
      waTemplateLang: body.data.waTemplateLang,
      auto: body.data.auto ? parseAutoCalls(body.data.auto) : (prev?.auto ?? AUTO_DEFAULTS),
    };
    if (!next.apiKey)
      return reply
        .code(400)
        .send({ error: "falta_api_key", message: "Pega la API key de ElevenLabs." });
    if (!next.agentId && !next.voiceId)
      return reply.code(400).send({
        error: "falta_agente_o_voz",
        message: "Pega el ID del agente (llamadas) o elige una voz (notas de voz).",
      });
    let agentName = "";
    try {
      if (next.agentId) agentName = (await checkAgent(next, opts.fetchImpl)).name;
      if (next.voiceId) {
        const voice = (await listVoices(next.apiKey, opts.fetchImpl)).find(
          (v) => v.id === next.voiceId,
        );
        if (!voice)
          throw new CallError("voz_no_existe", "Esa voz no está en tu cuenta de ElevenLabs.", 400);
        next.voiceName = voice.name;
      }
    } catch (e) {
      if (e instanceof CallError)
        return reply.code(e.status).send({ error: e.code, message: e.message });
      throw e;
    }
    await saveCallsConfig(db, req.ctx.tenantId, encryptionKey, next);
    await withTenant(db, req.ctx.tenantId, (tx) =>
      tx
        .insert(schema.auditLog)
        .values({ actorUserId: req.ctx.userId, action: "llamadas.configurar" }),
    );
    return {
      ...publicCallsConfig(next),
      agentName,
      ...urls(req.ctx.tenantId),
    };
  });

  app.delete("/api/integrations/llamadas", { preHandler: admins }, async (req) => {
    await saveCallsConfig(db, req.ctx.tenantId, encryptionKey, null);
    return { ok: true };
  });

  /** «Llamada de prueba»: el agente llama al número que pongas con un pedido ficticio. */
  app.post("/api/integrations/llamadas/test", { preHandler: admins }, async (req, reply) => {
    const body = testCallBody.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: "Escribe tu número de celular." });
    const [me] = await db.select({ name: user.name }).from(user).where(eq(user.id, req.ctx.userId));
    try {
      const r = await startTestCall(
        { db, encryptionKey, fetchImpl: opts.fetchImpl },
        req.ctx.tenantId,
        body.data.phone,
        { id: req.ctx.userId, name: me?.name ?? "" },
        new Date(),
        body.data.contexto,
      );
      return { ok: true, ...r };
    } catch (e) {
      if (e instanceof CallError)
        return reply.code(e.status).send({ error: e.code, message: e.message });
      throw e;
    }
  });

  /** «Llamar con IA»: el agente llama al cliente de un pedido en agencia. */
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/call",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const [me] = await db
        .select({ name: user.name })
        .from(user)
        .where(eq(user.id, req.ctx.userId));
      try {
        const r = await startPickupCall(
          { db, encryptionKey, fetchImpl: opts.fetchImpl },
          req.ctx.tenantId,
          req.params.id,
          { id: req.ctx.userId, name: me?.name ?? "" },
        );
        return { ok: true, ...r };
      } catch (e) {
        if (e instanceof CallError)
          return reply.code(e.status).send({ error: e.code, message: e.message });
        throw e;
      }
    },
  );

  // ---------- Webhook de fin de llamada (público, firmado) ----------
  await app.register(async (hook) => {
    // Cuerpo crudo: la firma se calcula sobre los bytes exactos.
    hook.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );
    hook.post<{ Params: { tenantId: string } }>(
      "/api/webhooks/elevenlabs/:tenantId",
      async (req, reply) => {
        const { tenantId } = req.params;
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(tenantId)) return reply.code(404).send();
        const cfg = await loadCallsConfig(db, tenantId, encryptionKey).catch(() => null);
        if (!cfg?.webhookSecret) return reply.code(404).send();
        const raw = req.body as Buffer;
        const sig = req.headers["elevenlabs-signature"];
        if (!verifyCallSignature(raw, typeof sig === "string" ? sig : undefined, cfg.webhookSecret))
          return reply.code(401).send({ error: "firma_invalida" });
        let event: CallWebhookEvent;
        try {
          event = JSON.parse(raw.toString("utf8"));
        } catch {
          return reply.code(400).send({ error: "json_invalido" });
        }
        const r = await withTenant(db, tenantId, (tx) => recordCallResult(tx, event));
        if (r?.problem)
          opts
            .onProblem?.({
              tenantId,
              orderId: r.orderId,
              problema: CALL_PROBLEMS[r.problem],
              nota: r.note,
            })
            .catch((err) =>
              req.log.error({ err: (err as Error).message }, "falló el aviso de problema"),
            );
        if (r?.alert === "retirado")
          opts
            .onPickup?.({ tenantId, orderId: r.orderId, kind: "retirado", source: "ia" })
            .catch((err) =>
              req.log.error({ err: (err as Error).message }, "falló el aviso de retiro"),
            );
        return { ok: true };
      },
    );

    /**
     * Webhook de inicio de ElevenLabs: el cliente llama o escribe al número de llamadas. Se
     * responde con los datos de su pedido en agencia (o datos generales si no tiene) para que
     * el agente no use los de ejemplo. Lo protege la cabecera con la clave del webhook.
     */
    hook.post<{ Params: { tenantId: string } }>(
      "/api/webhooks/elevenlabs/:tenantId/inicio",
      async (req, reply) => {
        const { tenantId } = req.params;
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(tenantId)) return reply.code(404).send();
        const cfg = await loadCallsConfig(db, tenantId, encryptionKey).catch(() => null);
        if (!cfg?.apiKey) return reply.code(404).send();
        const key = req.headers["x-selichat-key"];
        if (typeof key !== "string" || !sameSecret(key, initKeyOf(tenantId)))
          return reply.code(401).send({ error: "clave_invalida" });
        let body: { caller_id?: unknown };
        try {
          body = JSON.parse((req.body as Buffer).toString("utf8") || "{}");
        } catch {
          return reply.code(400).send({ error: "json_invalido" });
        }
        const caller = typeof body.caller_id === "string" ? body.caller_id : "";
        const dynamic_variables = await inboundCallVariables({ db }, tenantId, caller);
        // El saludo de siempre es para cuando llama la tienda («Le llamo porque…»): aquí es el
        // cliente quien llama o escribe (requiere permitir el primer mensaje en Security).
        const saludo = dynamic_variables.nombre
          ? `Hola ${dynamic_variables.nombre}, le saluda el asistente de ${dynamic_variables.tienda}. ¿En qué le puedo ayudar con su pedido?`
          : `Hola, le saluda el asistente de ${dynamic_variables.tienda}. ¿En qué le puedo ayudar?`;
        return {
          type: "conversation_initiation_client_data",
          dynamic_variables,
          conversation_config_override: { agent: { first_message: saludo } },
        };
      },
    );
  });
}

/** Compara claves sin filtrar por tiempo cuánto coinciden. */
function sameSecret(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
