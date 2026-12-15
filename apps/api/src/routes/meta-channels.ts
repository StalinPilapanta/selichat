/**
 * Integraciones → Messenger e Instagram: conectar una página de Facebook (y su Instagram) con
 * el token de la app de Meta de la tienda, y el webhook por donde llegan los mensajes.
 * Cada página es un canal «messenger» y su Instagram un canal «instagram»; la bandeja, la IA y
 * el envío son los mismos que en WhatsApp.
 */
import { randomBytes } from "node:crypto";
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
  },
) {
  const { auth, db, bus, wa } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);
  const api = (accessToken: string) =>
    new MetaPages({ accessToken, version: wa.graphVersion, fetchImpl: wa.fetchImpl });
  const webhookUrlOf = (id: string) => `${opts.publicBaseUrl}/api/webhooks/meta/${id}`;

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
        const owners = [...new Set(parsed.phoneNumberIds)];
        const targets = owners.length
          ? await withTenant(db, ch.tenantId, (tx) =>
              tx
                .select()
                .from(channels)
                .where(
                  and(
                    inArray(channels.phoneNumberId, owners),
                    inArray(channels.kind, [...META_KINDS]),
                  ),
                ),
            )
          : [];
        const seen = new Set<string>();
        for (const target of targets) {
          const events = await withTenant(db, ch.tenantId, (tx) => ingestMeta(tx, target, parsed));
          for (const e of events) {
            bus.publish(ch.tenantId, e);
            if (e.type === "message" && e.inbound) opts.onInbound?.(ch.tenantId, e.conversationId);
          }
          for (const m of parsed.messages)
            if (m.phoneNumberId === target.phoneNumberId) seen.add(`${target.id}|${m.from}`);
        }
        // Meta no manda el nombre del cliente: se pide aparte (sin demorar la respuesta).
        if (seen.size)
          void fillNames(ch.tenantId, targets, seen).catch((err) =>
            req.log.debug({ err: (err as Error).message }, "no se pudo leer el nombre en Meta"),
          );
        return reply.code(200).send({ ok: true });
      },
    );
  });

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

    const secretEnc = encryptSecret(appSecret, wa.encryptionKey);
    const tokenEnc = encryptSecret(pg.accessToken, wa.encryptionKey);
    const rows = [
      { kind: MESSENGER_KIND, name: pg.name, phoneNumberId: pg.id, displayPhone: pg.name },
      ...(ig && !taken.some((t) => t.id === ig.id)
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
    const created = await withTenant(db, req.ctx.tenantId, async (tx) => {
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
            metaAppId: appId,
            verifyToken: randomBytes(18).toString("base64url"),
            status: "pendiente",
          })
          .returning();
        if (!row) throw new Error("no se creó el canal");
        out.push(row);
        await tx
          .insert(auditLog)
          .values({ actorUserId: req.ctx.userId, action: "channel.created", target: row.id });
      }
      return out;
    });
    for (const c of created)
      await db
        .insert(channelRoutes)
        .values({ channelId: c.id, tenantId: c.tenantId, phoneNumberId: c.phoneNumberId });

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

  app.delete<{ Params: { id: string } }>(
    "/api/meta-channels/:id",
    { preHandler: admins },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send();
      const n = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const rows = await tx
          .delete(channels)
          .where(and(eq(channels.id, req.params.id), inArray(channels.kind, [...META_KINDS])))
          .returning({ id: channels.id });
        if (rows.length)
          await tx.insert(auditLog).values({
            actorUserId: req.ctx.userId,
            action: "channel.deleted",
            target: req.params.id,
          });
        return rows.length;
      });
      return reply.code(n ? 204 : 404).send();
    },
  );
}
