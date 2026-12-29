import { randomBytes } from "node:crypto";
import { type Database, schema, withTenant } from "@chatea/db";
import { decryptSecret, encryptSecret } from "@chatea/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { requireTenant } from "../plugins/tenant.js";
import type { RealtimeBus } from "../realtime.js";
import { Graph, GraphError } from "../whatsapp/graph.js";
import {
  addNumber,
  autoSetup,
  discover,
  embeddedSignupAccess,
  explainRegisterError,
  newPin,
  OnboardingError,
  resendCode,
  type StepResult,
  verifyAndRegister,
} from "../whatsapp/onboarding.js";
import { parseWebhook } from "../whatsapp/parse.js";
import {
  CHANNEL_ARCHIVED as ARCHIVED,
  type Channel,
  evolutionFor,
  graphFor,
  ingestWebhook,
  type WaConfig,
} from "../whatsapp/service.js";
import { verifySignature } from "../whatsapp/signature.js";

const { channels, channelRoutes, conversations, messageTemplates, auditLog } = schema;
const isUuid = (v: string) => z.uuid().safeParse(v).success;

const channelBody = z.object({
  name: z.string().trim().min(1).max(80),
  phoneNumberId: z
    .string()
    .trim()
    .regex(/^\d{5,30}$/, "Phone Number ID inválido"),
  wabaId: z
    .string()
    .trim()
    .regex(/^\d{5,30}$/, "WABA ID inválido"),
  accessToken: z.string().trim().min(20).max(2000),
  appSecret: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{32}$/i, "App Secret inválido (32 caracteres hex)"),
});
const channelPatch = channelBody.partial().omit({ phoneNumberId: true });
const codeMethod = z.enum(["SMS", "VOICE"]).default("SMS");

const templateBody = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/, "Solo minúsculas, números y guion bajo"),
  language: z.string().min(2).max(10),
  category: z.enum(["MARKETING", "UTILITY", "AUTHENTICATION"]),
  body: z.string().min(1).max(1024),
  /** Ejemplos para {{1}}, {{2}}… (Meta los exige para aprobar). */
  examples: z.array(z.string().min(1)).max(20).default([]),
  footer: z.string().max(60).optional(),
  /** Botón de Meta que pide al cliente permiso para llamarle por WhatsApp. */
  callPermission: z.boolean().optional(),
});

/** Arma los componentes de Meta; exige un ejemplo por cada {{n}}. */
function buildComponents(t: {
  body: string;
  examples: string[];
  footer?: string;
  callPermission?: boolean;
}) {
  const vars = [...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const count = vars.length ? Math.max(...vars) : 0;
  if (t.examples.length < count) return { missing: count };
  const components: Record<string, unknown>[] = [
    {
      type: "BODY",
      text: t.body,
      ...(count ? { example: { body_text: [t.examples.slice(0, count)] } } : {}),
    },
  ];
  if (t.footer) components.push({ type: "FOOTER", text: t.footer });
  if (t.callPermission) components.push({ type: "CALL_PERMISSION_REQUEST" });
  return { components };
}
const templateEdit = templateBody.pick({
  category: true,
  body: true,
  examples: true,
  footer: true,
});

export async function whatsappRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    bus: RealtimeBus;
    wa: WaConfig;
    publicBaseUrl: string;
    /** Agenda el turno del agente IA cuando escribe el cliente. */
    onInbound?: (tenantId: string, conversationId: string) => void;
  },
) {
  const { auth, db, bus, wa } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);

  const graphOpts = { version: wa.graphVersion, fetchImpl: wa.fetchImpl };
  const webhookUrlOf = (id: string) => `${opts.publicBaseUrl}/api/webhooks/whatsapp/${id}`;
  /** Suscribe la app y deja el webhook apuntando a Selichat (nunca lanza). */
  const setupChannel = (c: Channel) =>
    autoSetup(
      {
        accessToken: decryptSecret(c.accessTokenEnc, wa.encryptionKey),
        appSecret: decryptSecret(c.appSecretEnc, wa.encryptionKey),
        wabaId: c.wabaId,
        phoneNumberId: c.phoneNumberId,
        webhookUrl: webhookUrlOf(c.id),
        verifyToken: c.verifyToken,
      },
      graphOpts,
    );

  const publicChannel = (c: Channel) => ({
    id: c.id,
    /** whatsapp = API oficial de Meta; whatsapp_qr = conexión por QR (no oficial). */
    kind: c.kind,
    name: c.name,
    phoneNumberId: c.phoneNumberId,
    wabaId: c.wabaId,
    displayPhone: c.displayPhone,
    verifiedName: c.verifiedName,
    status: c.status,
    lastError: c.lastError,
    webhookVerifiedAt: c.webhookVerifiedAt,
    lastEventAt: c.lastEventAt,
    webhookUrl: webhookUrlOf(c.id),
    verifyToken: c.verifyToken,
  });

  // ---------- Webhook (público, sin sesión) ----------
  await app.register(async (hook) => {
    // Cuerpo crudo: la firma de Meta se calcula sobre los bytes exactos.
    hook.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: 3 * 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );

    const loadRoute = async (channelId: string) => {
      if (!isUuid(channelId)) return null;
      const [route] = await db
        .select()
        .from(channelRoutes)
        .where(eq(channelRoutes.channelId, channelId));
      if (!route) return null;
      const [ch] = await withTenant(db, route.tenantId, (tx) =>
        tx.select().from(channels).where(eq(channels.id, channelId)),
      );
      return ch ?? null;
    };

    /** Verificación que hace Meta al configurar el webhook. */
    hook.get<{ Params: { channelId: string }; Querystring: Record<string, string> }>(
      "/api/webhooks/whatsapp/:channelId",
      async (req, reply) => {
        const ch = await loadRoute(req.params.channelId);
        const q = req.query;
        if (!ch || q["hub.mode"] !== "subscribe" || q["hub.verify_token"] !== ch.verifyToken)
          return reply.code(403).send();
        await withTenant(db, ch.tenantId, (tx) =>
          tx.update(channels).set({ webhookVerifiedAt: new Date() }).where(eq(channels.id, ch.id)),
        );
        return reply.type("text/plain").send(q["hub.challenge"] ?? "");
      },
    );

    hook.post<{ Params: { channelId: string } }>(
      "/api/webhooks/whatsapp/:channelId",
      async (req, reply) => {
        const ch = await loadRoute(req.params.channelId);
        if (!ch) return reply.code(404).send();
        const raw = req.body as Buffer;
        const secret = decryptSecret(ch.appSecretEnc, wa.encryptionKey);
        if (
          !Buffer.isBuffer(raw) ||
          !verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, secret)
        ) {
          req.log.warn({ channelId: ch.id }, "webhook de WhatsApp con firma inválida");
          // Visible en Integraciones → WhatsApp: casi siempre es un App Secret equivocado.
          await withTenant(db, ch.tenantId, (tx) =>
            tx
              .update(channels)
              .set({
                status: "error",
                lastError: `Meta envió un webhook (${new Date().toISOString()}) pero la firma no coincide: revisa que el App Secret sea el de esta app de Meta.`,
              })
              .where(eq(channels.id, ch.id)),
          );
          return reply.code(401).send();
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString("utf8"));
        } catch {
          return reply.code(400).send();
        }
        const events = await withTenant(db, ch.tenantId, (tx) =>
          ingestWebhook(tx, ch, parseWebhook(payload)),
        );
        for (const e of events) {
          bus.publish(ch.tenantId, e);
          if (e.type === "message") opts.onInbound?.(ch.tenantId, e.conversationId);
        }
        return reply.code(200).send({ ok: true });
      },
    );
  });

  // ---------- Canales ----------
  app.get("/api/channels", { preHandler: anyMember }, async (req) => {
    // Los archivados solo guardan el historial: no se listan ni sirven para escribir.
    const rows = await withTenant(db, req.ctx.tenantId, (tx) =>
      tx.select().from(channels).where(ne(channels.status, ARCHIVED)),
    );
    return rows.map(publicChannel);
  });

  /** Paso 1 de la conexión: con token + App Secret, lista los números disponibles. */
  app.post("/api/channels/discover", { preHandler: admins }, async (req, reply) => {
    const body = channelBody
      .pick({ accessToken: true, appSecret: true })
      .extend({ wabaId: channelBody.shape.wabaId.optional() })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    try {
      const d = await discover(
        body.data.accessToken,
        body.data.appSecret,
        graphOpts,
        body.data.wabaId,
      );
      const taken = d.numbers.length
        ? await db
            .select({ phoneNumberId: channelRoutes.phoneNumberId })
            .from(channelRoutes)
            .where(
              inArray(
                channelRoutes.phoneNumberId,
                d.numbers.map((n) => n.phoneNumberId),
              ),
            )
        : [];
      const takenIds = new Set(taken.map((t) => t.phoneNumberId));
      return {
        ...d,
        numbers: d.numbers.map((n) => ({
          ...n,
          alreadyConnected: takenIds.has(n.phoneNumberId),
        })),
      };
    } catch (e) {
      if (e instanceof OnboardingError)
        return reply.code(400).send({ error: `whatsapp_${e.code}`, detail: e.message });
      throw e;
    }
  });

  const pinField = z.string().regex(/^\d{6}$/, "El PIN debe tener 6 dígitos");
  /** Registra el número en Meta; traduce los errores típicos del PIN. */
  const registerNumber = async (accessToken: string, phoneNumberId: string, pin: string) => {
    try {
      await new Graph({ accessToken, ...graphOpts }).registerPhone(phoneNumberId, pin);
      return null;
    } catch (e) {
      if (!(e instanceof GraphError)) throw e;
      return { error: "whatsapp_registro_fallido", detail: explainRegisterError(e) };
    }
  };
  const onboardingFailed = (e: unknown, reply: FastifyReply) => {
    if (e instanceof OnboardingError)
      return reply.code(400).send({ error: `whatsapp_${e.code}`, detail: e.message });
    throw e;
  };

  /** Número nuevo, paso A: lo agrega a la cuenta de WhatsApp y manda el código. */
  app.post("/api/channels/add-number", { preHandler: admins }, async (req, reply) => {
    const body = z
      .object({
        accessToken: channelBody.shape.accessToken,
        wabaId: channelBody.shape.wabaId,
        cc: z
          .string()
          .trim()
          .regex(/^\+?\d{1,4}$/, "Código de país inválido"),
        phone: z.string().trim().min(6).max(30),
        displayName: z.string().trim().min(3).max(120),
        method: codeMethod,
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    try {
      const { accessToken, ...input } = body.data;
      return await addNumber(accessToken, input, graphOpts);
    } catch (e) {
      return onboardingFailed(e, reply);
    }
  });

  /** Número nuevo: vuelve a mandar el código (SMS o llamada). */
  app.post("/api/channels/resend-code", { preHandler: admins }, async (req, reply) => {
    const body = z
      .object({
        accessToken: channelBody.shape.accessToken,
        phoneNumberId: channelBody.shape.phoneNumberId,
        method: codeMethod,
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    try {
      await resendCode(body.data.accessToken, body.data.phoneNumberId, body.data.method, graphOpts);
      return { ok: true };
    } catch (e) {
      return onboardingFailed(e, reply);
    }
  });

  /**
   * Número nuevo, paso B: verifica el código y lo registra con un PIN que genera Selichat.
   * Sin código (número ya verificado) solo registra.
   */
  app.post("/api/channels/verify-number", { preHandler: admins }, async (req, reply) => {
    const body = z
      .object({
        accessToken: channelBody.shape.accessToken,
        phoneNumberId: channelBody.shape.phoneNumberId,
        code: z
          .string()
          .trim()
          .regex(/^[\d\s-]{4,10}$/, "El código son 6 dígitos")
          .nullable()
          .default(null),
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    try {
      return await verifyAndRegister(
        body.data.accessToken,
        body.data.phoneNumberId,
        body.data.code,
        graphOpts,
      );
    } catch (e) {
      return onboardingFailed(e, reply);
    }
  });

  /** En la conexión (antes de crear el canal): registra un número «pendiente». */
  app.post("/api/channels/register-number", { preHandler: admins }, async (req, reply) => {
    const body = z
      .object({
        accessToken: channelBody.shape.accessToken,
        phoneNumberId: channelBody.shape.phoneNumberId,
        pin: pinField,
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const err = await registerNumber(body.data.accessToken, body.data.phoneNumberId, body.data.pin);
    return err ? reply.code(400).send(err) : { ok: true };
  });

  /** Lo mismo para un número ya conectado que quedó pendiente en Meta. */
  app.post<{ Params: { id: string } }>(
    "/api/channels/:id/register",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const body = z.object({ pin: pinField.optional() }).safeParse(req.body ?? {});
      if (!body.success)
        return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
      const [ch] = await withTenant(db, req.ctx.tenantId, (tx) =>
        tx.select().from(channels).where(eq(channels.id, req.params.id)),
      );
      if (!ch) return reply.code(404).send();
      const accessToken = decryptSecret(ch.accessTokenEnc, wa.encryptionKey);
      const saved = ch.twoStepPinEnc ? decryptSecret(ch.twoStepPinEnc, wa.encryptionKey) : null;
      // PIN escrito: se usa ese. Sin PIN: el que Selichat guardó y, si no hay o Meta no lo
      // acepta, uno nuevo (Meta lo acepta si el número no tiene verificación en dos pasos).
      let pin = body.data.pin ?? saved;
      let err = pin ? await registerNumber(accessToken, ch.phoneNumberId, pin) : null;
      if (!body.data.pin && (!pin || err)) {
        pin = newPin();
        err = await registerNumber(accessToken, ch.phoneNumberId, pin);
        if (err?.detail.startsWith("El PIN no coincide"))
          err = {
            ...err,
            detail:
              "El número tiene un PIN de verificación en dos pasos que Selichat no conoce. Escríbelo aquí; si nadie lo recuerda, desactiva la verificación en dos pasos del número en Meta (WhatsApp Manager → el número → Configuración) y vuelve a pulsar «Registrar número» sin PIN.",
          };
      }
      if (err || !pin) return reply.code(400).send(err);
      const registeredPin = pin;
      await withTenant(db, req.ctx.tenantId, (tx) =>
        tx
          .update(channels)
          .set({
            twoStepPinEnc: encryptSecret(registeredPin, wa.encryptionKey),
            ...(ch.status === "error" ? { status: "activo" as const, lastError: null } : {}),
          })
          .where(eq(channels.id, ch.id)),
      );
      return { ok: true, pinChanged: registeredPin !== (body.data.pin ?? saved) };
    },
  );

  const isTaken = async (phoneNumberId: string) => {
    const [taken] = await db
      .select({ id: channelRoutes.channelId })
      .from(channelRoutes)
      .where(eq(channelRoutes.phoneNumberId, phoneNumberId));
    return Boolean(taken);
  };

  /**
   * Crea el canal de la API oficial (conexión manual y Embedded Signup): valida el número con
   * Meta, guarda los secretos cifrados, crea la ruta del webhook y deja todo configurado.
   */
  const createChannel = async (
    ctx: { tenantId: string; userId: string },
    input: {
      name: string;
      phoneNumberId: string;
      wabaId: string;
      accessToken: string;
      appSecret: string;
      pin?: string | null;
    },
    action: "channel.created" | "channel.created_embedded",
  ): Promise<
    | { ok: true; channel: Channel; setup: Awaited<ReturnType<typeof setupChannel>> }
    | { ok: false; status: number; body: { error: string; detail?: string } }
  > => {
    if (await isTaken(input.phoneNumberId))
      return { ok: false, status: 409, body: { error: "numero_ya_conectado" } };

    const draft = {
      accessTokenEnc: encryptSecret(input.accessToken, wa.encryptionKey),
      appSecretEnc: encryptSecret(input.appSecret, wa.encryptionKey),
    } as Channel;
    let info: Awaited<ReturnType<ReturnType<typeof graphFor>["phoneNumber"]>>;
    try {
      info = await graphFor(draft, wa).phoneNumber(input.phoneNumberId);
    } catch (e) {
      const g = e as GraphError;
      return {
        ok: false,
        status: 400,
        body: {
          error: g.tokenInvalid ? "whatsapp_token_invalido" : "whatsapp_meta_error",
          detail: g.message,
        },
      };
    }

    const ch = await withTenant(db, ctx.tenantId, async (tx) => {
      const fields = {
        phoneNumberId: input.phoneNumberId,
        wabaId: input.wabaId,
        displayPhone: info.display_phone_number ?? "",
        verifiedName: info.verified_name ?? "",
        accessTokenEnc: draft.accessTokenEnc,
        appSecretEnc: draft.appSecretEnc,
        twoStepPinEnc: input.pin ? encryptSecret(input.pin, wa.encryptionKey) : null,
        status: "activo",
        lastError: null,
      };
      // El mismo número se había desconectado: vuelve el mismo canal, con sus chats y plantillas.
      const [old] = await tx
        .select({ id: channels.id, pin: channels.twoStepPinEnc })
        .from(channels)
        .where(
          and(
            eq(channels.kind, "whatsapp"),
            eq(channels.phoneNumberId, input.phoneNumberId),
            eq(channels.status, ARCHIVED),
          ),
        )
        .limit(1);
      const [row] = old
        ? await tx
            .update(channels)
            .set({ ...fields, twoStepPinEnc: fields.twoStepPinEnc ?? old.pin })
            .where(eq(channels.id, old.id))
            .returning()
        : await tx
            .insert(channels)
            .values({
              ...fields,
              name: input.name,
              verifyToken: randomBytes(18).toString("base64url"),
            })
            .returning();
      if (!row) throw new Error("no se creó el canal");
      await tx.insert(auditLog).values({
        actorUserId: ctx.userId,
        action: old ? "channel.reconnected" : action,
        target: row.id,
      });
      return row;
    });
    await db
      .insert(channelRoutes)
      .values({ channelId: ch.id, tenantId: ch.tenantId, phoneNumberId: ch.phoneNumberId });
    // Después de crear la ruta: Meta verifica el webhook llamando a esta misma API.
    const setup = await setupChannel(ch);
    return { ok: true, channel: ch, setup };
  };

  app.post("/api/channels", { preHandler: admins }, async (req, reply) => {
    const body = channelBody.extend({ pin: pinField.optional() }).safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const r = await createChannel(req.ctx, body.data, "channel.created");
    if (!r.ok) return reply.code(r.status).send(r.body);
    return reply.code(201).send({ ...publicChannel(r.channel), setup: r.setup });
  });

  // ---------- Embedded Signup («Conectar con Facebook») ----------
  const es = wa.embeddedSignup;

  /** La web solo muestra el botón si el API tiene la app de Meta configurada. */
  app.get("/api/channels/embedded-signup", { preHandler: admins }, async (_req, reply) => {
    if (!es) return reply.code(404).send({ error: "embedded_signup_no_configurado" });
    return {
      available: true,
      appId: es.appId,
      configId: es.configId,
      graphVersion: wa.graphVersion,
    };
  });

  /**
   * Termina la conexión del popup de Facebook: cambia el código por el token del negocio,
   * registra el número (PIN generado por Selichat) y crea el canal como la conexión manual.
   * El código, el token y el App Secret nunca se escriben en logs.
   */
  app.post("/api/channels/embedded-signup", { preHandler: admins }, async (req, reply) => {
    if (!es) return reply.code(404).send({ error: "embedded_signup_no_configurado" });
    const body = z
      .object({
        code: z.string().trim().min(10).max(4000),
        phoneNumberId: channelBody.shape.phoneNumberId,
        wabaId: channelBody.shape.wabaId,
        name: channelBody.shape.name.optional(),
      })
      .safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const { code, phoneNumberId, wabaId } = body.data;
    // Antes de gastar el código (dura 5 minutos y es de un solo uso).
    if (await isTaken(phoneNumberId)) return reply.code(409).send({ error: "numero_ya_conectado" });

    let access: Awaited<ReturnType<typeof embeddedSignupAccess>>;
    try {
      access = await embeddedSignupAccess({ code, wabaId, phoneNumberId }, es, graphOpts);
    } catch (e) {
      return onboardingFailed(e, reply);
    }

    // Número nuevo del popup: queda «pendiente» hasta registrarlo con un PIN de dos pasos.
    let pin: string | null = null;
    let register: StepResult = { ok: true, note: "El número ya estaba registrado." };
    if (access.phoneStatus !== "CONNECTED") {
      const candidate = newPin();
      const err = await registerNumber(access.accessToken, phoneNumberId, candidate);
      if (err) register = { ok: false, error: err.detail };
      else {
        pin = candidate;
        register = { ok: true };
      }
    }

    const r = await createChannel(
      req.ctx,
      {
        name: body.data.name ?? "WhatsApp principal",
        phoneNumberId,
        wabaId,
        accessToken: access.accessToken,
        appSecret: es.appSecret,
        pin,
      },
      "channel.created_embedded",
    );
    if (!r.ok) return reply.code(r.status).send(r.body);
    return reply.code(201).send({ ...publicChannel(r.channel), setup: r.setup, register });
  });

  app.patch<{ Params: { id: string } }>(
    "/api/channels/:id",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const body = channelPatch.safeParse(req.body);
      if (!body.success)
        return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
      const set: Partial<Channel> = {};
      if (body.data.name) set.name = body.data.name;
      if (body.data.wabaId) set.wabaId = body.data.wabaId;
      if (body.data.accessToken)
        set.accessTokenEnc = encryptSecret(body.data.accessToken, wa.encryptionKey);
      if (body.data.appSecret)
        set.appSecretEnc = encryptSecret(body.data.appSecret, wa.encryptionKey);
      const ch = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [row] = await tx
          .update(channels)
          .set(set)
          .where(eq(channels.id, req.params.id))
          .returning();
        if (row)
          await tx
            .insert(auditLog)
            .values({ actorUserId: req.ctx.userId, action: "channel.updated", target: row.id });
        return row;
      });
      return ch ? publicChannel(ch) : reply.code(404).send();
    },
  );

  /** Prueba el token contra Meta y actualiza el estado del canal. */
  app.post<{ Params: { id: string } }>(
    "/api/channels/:id/test",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      return withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx.select().from(channels).where(eq(channels.id, req.params.id));
        if (!ch) return reply.code(404).send();
        try {
          const info = await graphFor(ch, wa).phoneNumber(ch.phoneNumberId);
          const setup = await setupChannel(ch);
          if (!setup.subscribed.ok) throw new Error(setup.subscribed.error);
          const [row] = await tx
            .update(channels)
            .set({
              status: "activo",
              lastError: null,
              displayPhone: info.display_phone_number,
              verifiedName: info.verified_name,
            })
            .where(eq(channels.id, ch.id))
            .returning();
          return {
            ok: true,
            channel: row ? publicChannel(row) : null,
            qualityRating: info.quality_rating ?? null,
            setup,
          };
        } catch (e) {
          await tx
            .update(channels)
            .set({ status: "error", lastError: (e as Error).message })
            .where(eq(channels.id, ch.id));
          return reply
            .code(400)
            .send({ error: "whatsapp_meta_error", detail: (e as Error).message });
        }
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/channels/:id",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const n = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx
          .select({ id: channels.id, status: channels.status })
          .from(channels)
          .where(eq(channels.id, req.params.id));
        if (!ch || ch.status === ARCHIVED) return 0;
        const [chat] = await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.channelId, ch.id))
          .limit(1);
        // Con chats no se borra: el canal queda archivado y el historial sigue en el inbox.
        // Borrarlo se llevaría en cascada todas sus conversaciones y mensajes.
        const rows = chat
          ? await tx
              .update(channels)
              .set({ status: ARCHIVED, lastError: null })
              .where(eq(channels.id, ch.id))
              .returning({ id: channels.id, kind: channels.kind, instance: channels.phoneNumberId })
          : await tx.delete(channels).where(eq(channels.id, ch.id)).returning({
              id: channels.id,
              kind: channels.kind,
              instance: channels.phoneNumberId,
            });
        // Sin ruta el webhook ya no entra a este canal y el número queda libre para reconectarse.
        if (chat) await tx.delete(channelRoutes).where(eq(channelRoutes.channelId, ch.id));
        // Canal por QR: se cierra la sesión de WhatsApp y se borra su instancia.
        for (const r of rows)
          if (r.kind === "whatsapp_qr" && wa.evolution?.url)
            await evolutionFor(wa).remove(r.instance);
        if (rows.length)
          await tx.insert(auditLog).values({
            actorUserId: req.ctx.userId,
            action: chat ? "channel.disconnected" : "channel.deleted",
            target: req.params.id,
          });
        return rows.length;
      });
      return reply.code(n ? 204 : 404).send();
    },
  );

  // ---------- Plantillas ----------
  app.get<{ Params: { id: string } }>(
    "/api/channels/:id/templates",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      return withTenant(db, req.ctx.tenantId, (tx) =>
        tx
          .select()
          .from(messageTemplates)
          .where(eq(messageTemplates.channelId, req.params.id))
          .orderBy(messageTemplates.name),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/channels/:id/templates/sync",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      return withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx.select().from(channels).where(eq(channels.id, req.params.id));
        if (!ch) return reply.code(404).send();
        let list: Awaited<ReturnType<ReturnType<typeof graphFor>["listTemplates"]>>;
        try {
          list = await graphFor(ch, wa).listTemplates(ch.wabaId);
        } catch (e) {
          return reply
            .code(400)
            .send({ error: "whatsapp_meta_error", detail: (e as Error).message });
        }
        for (const t of list) {
          const values = {
            channelId: ch.id,
            metaId: t.id,
            name: t.name,
            language: t.language,
            category: t.category,
            status: t.status,
            rejectedReason:
              t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : null,
            components: t.components ?? [],
          };
          await tx
            .insert(messageTemplates)
            .values(values)
            .onConflictDoUpdate({
              target: [
                messageTemplates.channelId,
                messageTemplates.name,
                messageTemplates.language,
              ],
              set: values,
            });
        }
        return { synced: list.length };
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/channels/:id/templates",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const body = templateBody.safeParse(req.body);
      if (!body.success)
        return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
      const built = buildComponents(body.data);
      if ("missing" in built)
        return reply.code(400).send({ error: "faltan_ejemplos", count: built.missing });
      const { components } = built;

      return withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx.select().from(channels).where(eq(channels.id, req.params.id));
        if (!ch) return reply.code(404).send();
        try {
          const r = await graphFor(ch, wa).createTemplate(ch.wabaId, {
            name: body.data.name,
            language: body.data.language,
            category: body.data.category,
            components,
          });
          const [row] = await tx
            .insert(messageTemplates)
            .values({
              channelId: ch.id,
              metaId: r.id,
              name: body.data.name,
              language: body.data.language,
              category: r.category ?? body.data.category,
              status: r.status ?? "PENDING",
              components,
            })
            .onConflictDoUpdate({
              target: [
                messageTemplates.channelId,
                messageTemplates.name,
                messageTemplates.language,
              ],
              set: { metaId: r.id, status: r.status ?? "PENDING", components },
            })
            .returning();
          await tx
            .insert(auditLog)
            .values({ actorUserId: req.ctx.userId, action: "template.created", target: row?.id });
          return reply.code(201).send(row);
        } catch (e) {
          if (e instanceof GraphError)
            return reply.code(400).send({ error: "whatsapp_meta_error", detail: e.message });
          throw e;
        }
      });
    },
  );

  app.patch<{ Params: { id: string; tplId: string } }>(
    "/api/channels/:id/templates/:tplId",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id) || !isUuid(req.params.tplId)) return reply.code(404).send();
      const body = templateEdit.safeParse(req.body);
      if (!body.success)
        return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
      const built = buildComponents(body.data);
      if ("missing" in built)
        return reply.code(400).send({ error: "faltan_ejemplos", count: built.missing });
      const { components } = built;
      return withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx.select().from(channels).where(eq(channels.id, req.params.id));
        const [tpl] = await tx
          .select()
          .from(messageTemplates)
          .where(
            and(
              eq(messageTemplates.id, req.params.tplId),
              eq(messageTemplates.channelId, req.params.id),
            ),
          );
        if (!ch || !tpl) return reply.code(404).send();
        if (!tpl.metaId) return reply.code(400).send({ error: "plantilla_sin_meta" });
        // Meta solo deja cambiar la categoría si la plantilla no está aprobada.
        const category =
          tpl.status !== "APPROVED" && body.data.category !== tpl.category
            ? body.data.category
            : undefined;
        try {
          await graphFor(ch, wa).editTemplate(tpl.metaId, {
            ...(category ? { category } : {}),
            components,
          });
        } catch (e) {
          if (e instanceof GraphError)
            return reply.code(400).send({ error: "whatsapp_meta_error", detail: e.message });
          throw e;
        }
        const [row] = await tx
          .update(messageTemplates)
          .set({
            components,
            status: "PENDING",
            rejectedReason: null,
            ...(category ? { category } : {}),
          })
          .where(eq(messageTemplates.id, tpl.id))
          .returning();
        await tx
          .insert(auditLog)
          .values({ actorUserId: req.ctx.userId, action: "template.updated", target: tpl.id });
        return row;
      });
    },
  );

  app.delete<{ Params: { id: string; tplId: string } }>(
    "/api/channels/:id/templates/:tplId",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id) || !isUuid(req.params.tplId)) return reply.code(404).send();
      return withTenant(db, req.ctx.tenantId, async (tx) => {
        const [ch] = await tx.select().from(channels).where(eq(channels.id, req.params.id));
        const [tpl] = await tx
          .select()
          .from(messageTemplates)
          .where(
            and(
              eq(messageTemplates.id, req.params.tplId),
              eq(messageTemplates.channelId, req.params.id),
            ),
          );
        if (!ch || !tpl) return reply.code(404).send();
        if (tpl.metaId) {
          try {
            await graphFor(ch, wa).deleteTemplate(ch.wabaId, tpl.name, tpl.metaId);
          } catch (e) {
            // Si ya no existe en Meta, igual se borra aquí.
            if (!(e instanceof GraphError)) throw e;
            if (e.status !== 404 && e.code !== 100)
              return reply.code(400).send({ error: "whatsapp_meta_error", detail: e.message });
          }
        }
        await tx.delete(messageTemplates).where(eq(messageTemplates.id, tpl.id));
        await tx
          .insert(auditLog)
          .values({ actorUserId: req.ctx.userId, action: "template.deleted", target: tpl.name });
        return reply.code(204).send();
      });
    },
  );
}
