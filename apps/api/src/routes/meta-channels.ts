/**
 * Integraciones → Messenger e Instagram. Cada página es un canal «messenger» y su Instagram un
 * canal «instagram»; la bandeja, la IA y el envío son los mismos que en WhatsApp.
 *
 * Dos formas de conectar:
 * - «Conectar con Facebook» (recomendada): la tienda inicia sesión con la app de Selichat
 *   (Tech Provider) y elige sus páginas. Todas las tiendas comparten un solo webhook de
 *   plataforma (`/api/webhooks/meta`, firmado con el App Secret de Selichat) que reparte cada
 *   evento a la tienda dueña de la página o cuenta de Instagram.
 * - Conexión avanzada: token y App Secret de una app propia de la tienda, con webhook por canal
 *   (`/api/webhooks/meta/:channelId`).
 */
import { createHmac, randomBytes } from "node:crypto";
import { type Database, schema, withTenant } from "@chatea/db";
import { contactNetwork, decryptSecret, encryptSecret, metaUserId } from "@chatea/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import {
  INSTAGRAM_KIND,
  isMetaKind,
  MESSENGER_KIND,
  META_KINDS,
  type MetaError,
  type MetaPage,
  MetaPages,
  type ParsedMeta,
  parseMetaWebhook,
} from "../meta/pages.js";
import { requireTenant } from "../plugins/tenant.js";
import type { RealtimeBus } from "../realtime.js";
import { type Channel, ingestMeta, metaFor, type WaConfig } from "../whatsapp/service.js";
import { verifySignature } from "../whatsapp/signature.js";

const { channels, channelRoutes, contacts, auditLog } = schema;
const isUuid = (v: string) => z.uuid().safeParse(v).success;

const credentials = z.object({
  accessToken: z.string().trim().min(20).max(2000),
  appSecret: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{32}$/i, "App Secret inválido (32 caracteres hex)"),
});
const connectBody = credentials.extend({
  pageId: z
    .string()
    .trim()
    .regex(/^\d{5,30}$/, "Página inválida"),
  /** También conectar el Instagram vinculado a la página. */
  instagram: z.boolean().default(true),
});

const facebookBody = z
  .object({
    /** Token de usuario que entrega el popup de Facebook (configuración con token de usuario). */
    accessToken: z.string().trim().min(20).max(2000).optional(),
    /** Código del popup (configuración con token de usuario del sistema; dura 5 minutos). */
    code: z.string().trim().min(10).max(2000).optional(),
    /** También conectar el Instagram vinculado a cada página. */
    instagram: z.boolean().default(true),
  })
  .refine((b) => b.accessToken || b.code, { message: "falta accessToken o code" });

/** Permisos cuyo `target_ids` dice qué páginas compartió la tienda en el popup. */
const PAGE_SCOPES = ["pages_messaging", "pages_manage_metadata", "pages_show_list"];

/**
 * Token de verificación del webhook de plataforma: sale del App Secret, así no hace falta otra
 * variable de entorno y Selichat lo puede enviar a Meta al suscribir la app.
 */
export const platformVerifyToken = (appSecret: string) =>
  createHmac("sha256", appSecret).update("selichat:webhook:meta").digest("base64url").slice(0, 32);

/** App de Selichat en Meta (Tech Provider) para «Conectar con Facebook». */
export interface MetaPlatformApp {
  appId: string;
  appSecret: string;
  /** Configuración de «Facebook Login for Business» con permisos de Messenger/Instagram. */
  loginConfigId: string;
}

/** Resultado de cada paso de la conexión (para mostrar qué falta). */
type Step = { ok: true } | { ok: false; error: string };
const step = async (fn: () => Promise<unknown>): Promise<Step> => {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};

export async function metaChannelRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    bus: RealtimeBus;
    wa: WaConfig;
    publicBaseUrl: string;
    /** Agenda el turno del agente IA cuando escribe el cliente. */
    onInbound?: (tenantId: string, conversationId: string) => void;
    /** App de Selichat: activa el webhook de plataforma y «Conectar con Facebook». */
    platform?: MetaPlatformApp;
  },
) {
  const { auth, db, bus, wa, platform } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);
  const api = (accessToken: string) =>
    new MetaPages({ accessToken, version: wa.graphVersion, fetchImpl: wa.fetchImpl });
  const webhookUrlOf = (id: string) => `${opts.publicBaseUrl}/api/webhooks/meta/${id}`;
  const platformUrl = `${opts.publicBaseUrl}/api/webhooks/meta`;
  const viaSelichat = (c: Pick<Channel, "metaAppId">) =>
    Boolean(platform && c.metaAppId === platform.appId);

  const publicChannel = (c: Channel) => ({
    id: c.id,
    kind: c.kind,
    name: c.name,
    /** Id de la página o de la cuenta de Instagram. */
    accountId: c.phoneNumberId,
    pageId: c.wabaId,
    /** @usuario de Instagram o nombre de la página. */
    handle: c.displayPhone,
    status: c.status,
    lastError: c.lastError,
    webhookVerifiedAt: c.webhookVerifiedAt,
    lastEventAt: c.lastEventAt,
    /** Conectado con «Conectar con Facebook» (app de Selichat, webhook de plataforma). */
    viaSelichat: viaSelichat(c),
    webhookUrl: webhookUrlOf(c.id),
    verifyToken: c.verifyToken,
  });

  const metaError = (e: unknown) => {
    const m = e as MetaError;
    return { error: m.tokenInvalid ? "meta_token_invalido" : "meta_error", detail: m.message };
  };

  // ---------- Webhook (público, sin sesión) ----------
  await app.register(async (hook) => {
    // Cuerpo crudo: la firma de Meta se calcula sobre los bytes exactos.
    hook.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: 3 * 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );

    const loadChannel = async (channelId: string) => {
      if (!isUuid(channelId)) return null;
      const [route] = await db
        .select()
        .from(channelRoutes)
        .where(eq(channelRoutes.channelId, channelId));
      if (!route) return null;
      const [ch] = await withTenant(db, route.tenantId, (tx) =>
        tx.select().from(channels).where(eq(channels.id, channelId)),
      );
      return ch && isMetaKind(ch.kind) ? ch : null;
    };

    /** Verificación que hace Meta al configurar el webhook de la app. */
    hook.get<{ Params: { channelId: string }; Querystring: Record<string, string> }>(
      "/api/webhooks/meta/:channelId",
      async (req, reply) => {
        const ch = await loadChannel(req.params.channelId);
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
      "/api/webhooks/meta/:channelId",
      async (req, reply) => {
        const ch = await loadChannel(req.params.channelId);
        if (!ch) return reply.code(404).send();
        const raw = req.body as Buffer;
        const secret = decryptSecret(ch.appSecretEnc, wa.encryptionKey);
        if (
          !Buffer.isBuffer(raw) ||
          !verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, secret)
        ) {
          req.log.warn({ channelId: ch.id }, "webhook de Meta con firma inválida");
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
        const parsed = parseMetaWebhook(payload);
        // La app tiene un solo webhook por tipo («page» / «instagram»): puede traer eventos de
        // otra página de la misma tienda. Cada entrada va al canal de su página o cuenta.
        await deliver(ch.tenantId, parsed, null, req.log);
        return reply.code(200).send({ ok: true });
      },
    );

    // ---------- Webhook de plataforma (app de Selichat, todas las tiendas) ----------
    if (platform) {
      const verifyToken = platformVerifyToken(platform.appSecret);
      hook.get<{ Querystring: Record<string, string> }>(
        "/api/webhooks/meta",
        async (req, reply) => {
          const q = req.query;
          if (q["hub.mode"] !== "subscribe" || q["hub.verify_token"] !== verifyToken)
            return reply.code(403).send();
          return reply.type("text/plain").send(q["hub.challenge"] ?? "");
        },
      );
      hook.post("/api/webhooks/meta", async (req, reply) => {
        const raw = req.body as Buffer;
        if (
          !Buffer.isBuffer(raw) ||
          !verifySignature(
            raw,
            req.headers["x-hub-signature-256"] as string | undefined,
            platform.appSecret,
          )
        ) {
          req.log.warn("webhook de plataforma de Meta con firma inválida");
          return reply.code(401).send();
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString("utf8"));
        } catch {
          return reply.code(400).send();
        }
        const parsed = parseMetaWebhook(payload);
        const owners = [...new Set(parsed.phoneNumberIds)];
        // Cada página o cuenta de Instagram pertenece a una sola tienda (ruta única).
        const routes = owners.length
          ? await db
              .select()
              .from(channelRoutes)
              .where(inArray(channelRoutes.phoneNumberId, owners))
          : [];
        for (const tenantId of new Set(routes.map((r) => r.tenantId)))
          await deliver(tenantId, parsed, platform.appId, req.log);
        // Siempre 200: Meta reintenta (y termina desactivando el webhook) si no.
        return reply.code(200).send({ ok: true });
      });
    }
  });

  /**
   * Guarda los eventos en los canales de la tienda dueños de cada página o cuenta.
   * Con `appId`, solo los conectados con esa app (el webhook de plataforma no toca canales de
   * una app propia de la tienda, que tienen su propio webhook).
   */
  async function deliver(
    tenantId: string,
    parsed: ParsedMeta,
    appId: string | null,
    log: { debug: (o: object, m: string) => void },
  ) {
    const owners = [...new Set(parsed.phoneNumberIds)];
    if (!owners.length) return;
    const targets = await withTenant(db, tenantId, (tx) =>
      tx
        .select()
        .from(channels)
        .where(
          and(
            inArray(channels.phoneNumberId, owners),
            inArray(channels.kind, [...META_KINDS]),
            ...(appId ? [eq(channels.metaAppId, appId)] : []),
          ),
        ),
    );
    const seen = new Set<string>();
    for (const target of targets) {
      const events = await withTenant(db, tenantId, (tx) => ingestMeta(tx, target, parsed));
      for (const e of events) {
        bus.publish(tenantId, e);
        if (e.type === "message" && e.inbound) opts.onInbound?.(tenantId, e.conversationId);
      }
      for (const m of parsed.messages)
        if (m.phoneNumberId === target.phoneNumberId) seen.add(`${target.id}|${m.from}`);
    }
    // Meta no manda el nombre del cliente: se pide aparte (sin demorar la respuesta).
    if (seen.size)
      void fillNames(tenantId, targets, seen).catch((err) =>
        log.debug({ err: (err as Error).message }, "no se pudo leer el nombre en Meta"),
      );
  }

  /** Nombre del cliente de Messenger / Instagram la primera vez que escribe. */
  async function fillNames(tenantId: string, targets: Channel[], seen: Set<string>) {
    for (const key of seen) {
      const [channelId, phone] = key.split("|") as [string, string];
      const ch = targets.find((t) => t.id === channelId);
      const net = contactNetwork(phone);
      if (!ch || net === "whatsapp") continue;
      const [c] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(
            and(eq(contacts.phone, phone), isNull(contacts.profileName), isNull(contacts.name)),
          ),
      );
      if (!c) continue;
      const name = await metaFor(ch, wa).profile(metaUserId(phone), net);
      if (!name) continue;
      await withTenant(db, tenantId, (tx) =>
        tx.update(contacts).set({ profileName: name }).where(eq(contacts.id, c.id)),
      );
    }
  }

  // ---------- Canales de Messenger e Instagram ----------
  app.get("/api/meta-channels", { preHandler: anyMember }, async (req) => {
    const rows = await withTenant(db, req.ctx.tenantId, (tx) =>
      tx
        .select()
        .from(channels)
        .where(inArray(channels.kind, [...META_KINDS])),
    );
    return rows.map(publicChannel);
  });

  /** Paso 1: con el token y el App Secret, las páginas que se pueden conectar. */
  app.post("/api/meta-channels/discover", { preHandler: admins }, async (req, reply) => {
    const body = credentials.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    let pages: MetaPage[];
    try {
      pages = await api(body.data.accessToken).pages();
    } catch (e) {
      return reply.code(400).send(metaError(e));
    }
    const ids = pages.flatMap((p) => [p.id, ...(p.instagram ? [p.instagram.id] : [])]);
    const taken = ids.length
      ? await db
          .select({ id: channelRoutes.phoneNumberId })
          .from(channelRoutes)
          .where(inArray(channelRoutes.phoneNumberId, ids))
      : [];
    const used = new Set(taken.map((t) => t.id));
    return {
      pages: pages.map((p) => ({
        id: p.id,
        name: p.name,
        connected: used.has(p.id),
        // Sin MODERATE (o MANAGE) no se pueden leer ni responder los mensajes de la página.
        canMessage: !p.tasks.length || p.tasks.includes("MODERATE") || p.tasks.includes("MANAGE"),
        instagram: p.instagram ? { ...p.instagram, connected: used.has(p.instagram.id) } : null,
      })),
    };
  });

  /** Paso 2: conecta la página (Messenger) y, si se pide, su Instagram. */
  app.post("/api/meta-channels", { preHandler: admins }, async (req, reply) => {
    const body = connectBody.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const { accessToken, appSecret, pageId } = body.data;

    // Token de 60 días: así el de la página no vence (con uno de usuario del sistema ya es así).
    let appId: string;
    let page: MetaPage | undefined;
    try {
      appId = (await api(accessToken).tokenApp()).id;
      const userToken = await api(accessToken).longLived(appId, appSecret);
      page = (await api(userToken).pages()).find((p) => p.id === pageId);
    } catch (e) {
      return reply.code(400).send(metaError(e));
    }
    if (!page?.accessToken)
      return reply.code(404).send({
        error: "pagina_no_encontrada",
        detail: "El token no tiene acceso a esa página (revisa los permisos al generarlo).",
      });
    const pg = page;
    const ig = body.data.instagram ? pg.instagram : null;
    const taken = await db
      .select({ id: channelRoutes.phoneNumberId })
      .from(channelRoutes)
      .where(inArray(channelRoutes.phoneNumberId, [pg.id, ...(ig ? [ig.id] : [])]));
    if (taken.some((t) => t.id === pg.id))
      return reply.code(409).send({ error: "pagina_ya_conectada" });

    const created = await createChannels(
      req.ctx,
      pg,
      ig && !taken.some((t) => t.id === ig.id) ? ig : null,
      { appId, appSecret },
      "channel.created",
    );

    // Después de crear las rutas: Meta verifica el webhook llamando a esta misma API.
    const meta = api(pg.accessToken);
    const appToken = `${appId}|${appSecret}`;
    const messenger = created.find((c) => c.kind === MESSENGER_KIND);
    const instagram = created.find((c) => c.kind === INSTAGRAM_KIND);
    const setup = {
      page: await step(() => meta.subscribePage(pg.id, pg.accessToken)),
      messengerWebhook: messenger
        ? await step(() =>
            meta.subscribeAppWebhook(
              appId,
              appToken,
              "page",
              webhookUrlOf(messenger.id),
              messenger.verifyToken,
            ),
          )
        : null,
      instagramWebhook: instagram
        ? await step(() =>
            meta.subscribeAppWebhook(
              appId,
              appToken,
              "instagram",
              webhookUrlOf(instagram.id),
              instagram.verifyToken,
            ),
          )
        : null,
    };
    const failures = [setup.page, setup.messengerWebhook, setup.instagramWebhook]
      .map((s) => (s && !s.ok ? s.error : ""))
      .filter(Boolean);
    const ready = failures.length === 0;
    const fresh = await withTenant(db, req.ctx.tenantId, async (tx) => {
      const ids = created.map((c) => c.id);
      await tx
        .update(channels)
        .set(
          ready
            ? { status: "activo", lastError: null }
            : { status: "error", lastError: failures.join(" · ").slice(0, 500) },
        )
        .where(inArray(channels.id, ids));
      return tx.select().from(channels).where(inArray(channels.id, ids));
    });
    return reply.code(201).send({ channels: fresh.map(publicChannel), setup, ready });
  });

  /** Crea el canal de la página (y de su Instagram) con su ruta de webhook. */
  async function createChannels(
    ctx: { tenantId: string; userId: string },
    pg: MetaPage,
    ig: MetaPage["instagram"],
    metaApp: { appId: string; appSecret: string },
    action: "channel.created" | "channel.created_facebook",
  ) {
    const secretEnc = encryptSecret(metaApp.appSecret, wa.encryptionKey);
    const tokenEnc = encryptSecret(pg.accessToken, wa.encryptionKey);
    const rows = [
      { kind: MESSENGER_KIND, name: pg.name, phoneNumberId: pg.id, displayPhone: pg.name },
      ...(ig
        ? [
            {
              kind: INSTAGRAM_KIND,
              name: ig.name || ig.username || pg.name,
              phoneNumberId: ig.id,
              displayPhone: ig.username ? `@${ig.username}` : "",
            },
          ]
        : []),
    ];
    const created = await withTenant(db, ctx.tenantId, async (tx) => {
      const out: Channel[] = [];
      for (const r of rows) {
        const [row] = await tx
          .insert(channels)
          .values({
            ...r,
            wabaId: pg.id,
            verifiedName: pg.name,
            accessTokenEnc: tokenEnc,
            appSecretEnc: secretEnc,
            metaAppId: metaApp.appId,
            verifyToken: randomBytes(18).toString("base64url"),
            status: "pendiente",
          })
          .returning();
        if (!row) throw new Error("no se creó el canal");
        out.push(row);
        await tx.insert(auditLog).values({ actorUserId: ctx.userId, action, target: row.id });
      }
      return out;
    });
    for (const c of created)
      await db
        .insert(channelRoutes)
        .values({ channelId: c.id, tenantId: c.tenantId, phoneNumberId: c.phoneNumberId });
    return created;
  }

  // ---------- «Conectar con Facebook» (app de Selichat) ----------

  /** La web solo muestra el botón si el API tiene la app y la configuración de inicio de sesión. */
  app.get("/api/meta-channels/facebook", { preHandler: admins }, async (_req, reply) => {
    if (!platform?.loginConfigId) return reply.code(404).send({ error: "facebook_no_configurado" });
    return {
      available: true,
      appId: platform.appId,
      configId: platform.loginConfigId,
      graphVersion: wa.graphVersion,
    };
  });

  /**
   * Termina «Conectar con Facebook»: cambia el código por el token de la tienda, comprueba que
   * es de la app de Selichat y conecta cada página que la tienda compartió en el popup (con su
   * Instagram). El código y los tokens nunca se escriben en logs ni vuelven al navegador.
   */
  app.post("/api/meta-channels/facebook", { preHandler: admins }, async (req, reply) => {
    if (!platform?.loginConfigId) return reply.code(404).send({ error: "facebook_no_configurado" });
    const body = facebookBody.safeParse(req.body);
    if (!body.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: body.error.issues });
    const { appId, appSecret } = platform;
    const appApi = api(`${appId}|${appSecret}`);

    let token: string;
    if (body.data.accessToken) token = body.data.accessToken;
    else
      try {
        token = await appApi.exchangeCode(appId, appSecret, body.data.code ?? "");
      } catch (e) {
        const m = e as MetaError;
        // El mensaje de Meta no lleva secretos: sirve para saber por qué rechazó el código.
        req.log.warn(
          { status: m.status, code: m.code, subcode: m.subcode, err: m.message },
          "Meta rechazó el código de «Conectar con Facebook»",
        );
        if (m.status !== 0 && m.status < 500)
          return reply.code(400).send({
            error: "codigo_invalido",
            detail:
              "Facebook no aceptó la autorización: venció (dura 5 minutos) o ya se usó. Vuelve a pulsar «Conectar con Facebook».",
          });
        return reply.code(502).send(metaError(e));
      }
    // El token viene del navegador o de Meta: siempre se comprueba que es válido y de Selichat.
    const dbg = await appApi.debugToken(token).catch((e: MetaError) => {
      req.log.warn({ err: e.message }, "debug_token falló en «Conectar con Facebook»");
      return null;
    });
    if (!dbg || dbg.is_valid === false || dbg.app_id !== appId)
      return reply.code(400).send({
        error: "codigo_invalido",
        detail:
          "Facebook entregó una autorización que no es válida para Selichat. Vuelve a pulsar «Conectar con Facebook».",
      });
    // Páginas que la tienda eligió en el popup (si Meta las informa).
    const chosen = [
      ...new Set(
        (dbg?.granular_scopes ?? [])
          .filter((g) => PAGE_SCOPES.includes(g.scope))
          .flatMap((g) => g.target_ids ?? []),
      ),
    ];

    // Token de 60 días si es de usuario (así el de la página no vence); uno de usuario del
    // sistema ya es permanente y se usa igual.
    const userToken = await api(token).longLived(appId, appSecret);
    const userApi = api(userToken);
    let pages = await userApi.pages().catch(() => [] as MetaPage[]);
    if (chosen.length) {
      pages = pages.filter((p) => chosen.includes(p.id));
      for (const id of chosen.filter((id) => !pages.some((p) => p.id === id))) {
        const p = await userApi.page(id).catch(() => null);
        if (p?.accessToken) pages.push(p);
      }
    }
    if (!pages.length)
      return reply.code(400).send({
        error: "sin_paginas",
        detail:
          "Facebook no compartió ninguna página con Selichat. Vuelve a conectar y marca la página de tu tienda en el popup.",
      });

    const ids = pages.flatMap((p) => [p.id, ...(p.instagram ? [p.instagram.id] : [])]);
    const taken = new Set(
      (
        await db
          .select({ id: channelRoutes.phoneNumberId })
          .from(channelRoutes)
          .where(inArray(channelRoutes.phoneNumberId, ids))
      ).map((t) => t.id),
    );
    const skipped: { name: string; reason: string }[] = [];
    const pageSteps: { id: string; name: string; step: Step }[] = [];
    const created: Channel[] = [];
    for (const pg of pages) {
      if (!pg.accessToken) {
        skipped.push({ name: pg.name, reason: "Meta no dio acceso a sus mensajes." });
        continue;
      }
      if (taken.has(pg.id)) {
        skipped.push({ name: pg.name, reason: "Ya está conectada en Selichat." });
        continue;
      }
      if (pg.tasks.length && !pg.tasks.includes("MODERATE") && !pg.tasks.includes("MANAGE")) {
        skipped.push({
          name: pg.name,
          reason:
            "Tu usuario no puede responder mensajes de esa página (necesita rol de moderador o administrador).",
        });
        continue;
      }
      const ig =
        body.data.instagram && pg.instagram && !taken.has(pg.instagram.id) ? pg.instagram : null;
      const made = await createChannels(
        req.ctx,
        pg,
        ig,
        { appId, appSecret },
        "channel.created_facebook",
      );
      created.push(...made);
      pageSteps.push({
        id: pg.id,
        name: pg.name,
        step: await step(() => userApi.subscribePage(pg.id, pg.accessToken)),
      });
    }
    if (!created.length)
      return reply.code(409).send({
        error: "pagina_ya_conectada",
        detail: skipped.map((x) => `${x.name}: ${x.reason}`).join(" · "),
        skipped,
      });

    // Webhook de plataforma de la app (idempotente: queda igual si ya estaba).
    const appToken = `${appId}|${appSecret}`;
    const verifyToken = platformVerifyToken(appSecret);
    const setup = {
      pages: pageSteps,
      messengerWebhook: await step(() =>
        appApi.subscribeAppWebhook(appId, appToken, "page", platformUrl, verifyToken),
      ),
      instagramWebhook: created.some((c) => c.kind === INSTAGRAM_KIND)
        ? await step(() =>
            appApi.subscribeAppWebhook(appId, appToken, "instagram", platformUrl, verifyToken),
          )
        : null,
    };
    const appFailures = [setup.messengerWebhook, setup.instagramWebhook]
      .map((x) => (x && !x.ok ? x.error : ""))
      .filter(Boolean);
    const fresh = await withTenant(db, req.ctx.tenantId, async (tx) => {
      for (const c of created) {
        const own = pageSteps.find((p) => p.id === c.wabaId)?.step;
        const failures = [...(own && !own.ok ? [own.error] : []), ...appFailures];
        await tx
          .update(channels)
          .set(
            failures.length
              ? { status: "error", lastError: failures.join(" · ").slice(0, 500) }
              : { status: "activo", lastError: null },
          )
          .where(eq(channels.id, c.id));
      }
      return tx
        .select()
        .from(channels)
        .where(
          inArray(
            channels.id,
            created.map((c) => c.id),
          ),
        );
    });
    const ready = fresh.every((c) => c.status === "activo");
    return reply.code(201).send({ channels: fresh.map(publicChannel), setup, skipped, ready });
  });

  app.delete<{ Params: { id: string } }>(
    "/api/meta-channels/:id",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const r = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [row] = await tx
          .delete(channels)
          .where(and(eq(channels.id, req.params.id), inArray(channels.kind, [...META_KINDS])))
          .returning();
        if (!row) return null;
        await tx.insert(auditLog).values({
          actorUserId: req.ctx.userId,
          action: "channel.deleted",
          target: req.params.id,
        });
        // ¿Queda otro canal (Messenger o Instagram) de la misma página?
        const [rest] = await tx
          .select({ id: channels.id })
          .from(channels)
          .where(eq(channels.wabaId, row.wabaId))
          .limit(1);
        return { row, last: !rest };
      });
      if (!r) return reply.code(404).send();
      // Con la app de Selichat: sin canales de esa página, la app deja de recibir sus mensajes.
      if (r.last && viaSelichat(r.row)) {
        const pageToken = decryptSecret(r.row.accessTokenEnc, wa.encryptionKey);
        await api(pageToken)
          .unsubscribePage(r.row.wabaId, pageToken)
          .catch((err) =>
            req.log.warn({ err: (err as Error).message }, "no se pudo quitar la app de la página"),
          );
      }
      return reply.code(204).send();
    },
  );
}
