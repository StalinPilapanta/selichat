/**
 * WhatsApp por QR (no oficial, vía Evolution API): crear el canal, mostrar el QR, estado de la
 * conexión y el webhook por el que llegan los mensajes. Los canales de la API oficial de Meta
 * siguen en routes/whatsapp.ts y no pasan por aquí.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Database, schema, withTenant } from "@chatea/db";
import { decryptSecret, encryptSecret } from "@chatea/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { requireTenant } from "../plugins/tenant.js";
import type { RealtimeBus } from "../realtime.js";
import { EvolutionError, parseEvolution, QR_KIND, type QrState } from "../whatsapp/evolution.js";
import {
  type Channel,
  evolutionFor,
  ingestOwnMessages,
  ingestWebhook,
  isQr,
  type WaConfig,
} from "../whatsapp/service.js";

const { channels, channelRoutes, auditLog } = schema;
const isUuid = (v: string) => z.uuid().safeParse(v).success;

const createBody = z.object({
  name: z.string().trim().min(2).max(60),
  /** El dueño acepta que es una conexión no oficial y que WhatsApp puede suspender el número. */
  acceptRisk: z.literal(true, { error: "Debes aceptar el aviso para conectar por QR." }),
});

/** Estado del canal según la sesión de WhatsApp. */
const STATUS: Record<QrState, { status: string; lastError: string | null }> = {
  conectado: { status: "activo", lastError: null },
  conectando: { status: "pendiente", lastError: null },
  desconectado: {
    status: "error",
    lastError: "WhatsApp se desconectó: vuelve a escanear el código QR.",
  },
};

export async function whatsappQrRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    bus: RealtimeBus;
    wa: WaConfig;
    publicBaseUrl: string;
    onInbound?: (tenantId: string, conversationId: string) => void;
  },
) {
  const { auth, db, bus, wa } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);
  const available = Boolean(wa.evolution?.url);

  const fail = (e: unknown) => ({
    error: "qr_no_disponible",
    message: e instanceof EvolutionError ? e.message : "No se pudo conectar con WhatsApp por QR.",
  });
  const setState = (ch: Channel, state: QrState) =>
    withTenant(db, ch.tenantId, (tx) =>
      tx.update(channels).set(STATUS[state]).where(eq(channels.id, ch.id)),
    );
  const ownQr = async (tenantId: string, id: string) => {
    if (!isUuid(id)) return null;
    const [ch] = await withTenant(db, tenantId, (tx) =>
      tx.select().from(channels).where(eq(channels.id, id)),
    );
    return ch && isQr(ch) ? ch : null;
  };

  /** ¿La plataforma tiene activo el servicio de WhatsApp por QR? */
  app.get("/api/channels/qr/available", { preHandler: anyMember }, async () => ({ available }));

  /** Crea el canal y devuelve el primer QR para escanear. */
  app.post("/api/channels/qr", { preHandler: admins }, async (req, reply) => {
    if (!available) return reply.code(409).send(fail(null));
    const body = createBody.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    const secret = randomBytes(24).toString("base64url");
    const instance = `selichat-${randomBytes(9).toString("hex")}`;
    const ch = await withTenant(db, req.ctx.tenantId, async (tx) => {
      const [row] = await tx
        .insert(channels)
        .values({
          kind: QR_KIND,
          name: body.data.name,
          // En canales QR este campo guarda el nombre de la instancia de Evolution.
          phoneNumberId: instance,
          wabaId: "",
          accessTokenEnc: encryptSecret("-", wa.encryptionKey),
          // Secreto con el que Evolution firma sus webhooks hacia Selichat.
          appSecretEnc: encryptSecret(secret, wa.encryptionKey),
          verifyToken: randomBytes(18).toString("base64url"),
          status: "pendiente",
        })
        .returning();
      if (!row) throw new Error("no se creó el canal");
      await tx
        .insert(auditLog)
        .values({ actorUserId: req.ctx.userId, action: "channel.qr_created", target: row.id });
      return row;
    });
    await db
      .insert(channelRoutes)
      .values({ channelId: ch.id, tenantId: ch.tenantId, phoneNumberId: instance });
    try {
      const { qr } = await evolutionFor(wa).createInstance(instance, {
        url: `${opts.publicBaseUrl}/api/webhooks/evolution/${ch.id}`,
        secret,
      });
      return reply.code(201).send({ id: ch.id, name: ch.name, state: "conectando", qr });
    } catch (e) {
      // Sin instancia el canal no sirve: no se deja a medias.
      await withTenant(db, ch.tenantId, (tx) => tx.delete(channels).where(eq(channels.id, ch.id)));
      return reply.code(502).send(fail(e));
    }
  });

  /** Estado de la conexión y, si falta vincular, el QR vigente. La pantalla lo consulta seguido. */
  app.get<{ Params: { id: string } }>(
    "/api/channels/:id/qr",
    { preHandler: anyMember },
    async (req, reply) => {
      const ch = await ownQr(req.ctx.tenantId, req.params.id);
      if (!ch) return reply.code(404).send();
      try {
        const ev = evolutionFor(wa);
        const state = await ev.state(ch.phoneNumberId);
        await setState(ch, state);
        const qr = state === "conectado" ? null : (await ev.connect(ch.phoneNumberId)).qr;
        return { state, qr };
      } catch (e) {
        return reply.code(502).send(fail(e));
      }
    },
  );

  /** Cierra la sesión de WhatsApp (el canal y sus chats se conservan; se puede volver a escanear). */
  app.post<{ Params: { id: string } }>(
    "/api/channels/:id/qr/disconnect",
    { preHandler: admins },
    async (req, reply) => {
      const ch = await ownQr(req.ctx.tenantId, req.params.id);
      if (!ch) return reply.code(404).send();
      try {
        await evolutionFor(wa).logout(ch.phoneNumberId);
      } catch (e) {
        return reply.code(502).send(fail(e));
      }
      await setState(ch, "desconectado");
      return { ok: true };
    },
  );

  // ---------- Webhook de Evolution (público, protegido con el secreto del canal) ----------
  app.post<{ Params: { channelId: string } }>(
    "/api/webhooks/evolution/:channelId",
    { bodyLimit: 5 * 1024 * 1024 },
    async (req, reply) => {
      if (!isUuid(req.params.channelId)) return reply.code(404).send();
      const [route] = await db
        .select()
        .from(channelRoutes)
        .where(eq(channelRoutes.channelId, req.params.channelId));
      if (!route) return reply.code(404).send();
      const [ch] = await withTenant(db, route.tenantId, (tx) =>
        tx.select().from(channels).where(eq(channels.id, route.channelId)),
      );
      if (!ch || !isQr(ch)) return reply.code(404).send();
      const expected = Buffer.from(decryptSecret(ch.appSecretEnc, wa.encryptionKey));
      const got = Buffer.from(String(req.headers["x-selichat-secret"] ?? ""));
      if (got.length !== expected.length || !timingSafeEqual(got, expected))
        return reply.code(401).send();

      const ev = parseEvolution(req.body, ch.phoneNumberId);
      // El webhook solo vale para la instancia de este canal.
      if (ev.instance && ev.instance !== ch.phoneNumberId) return reply.code(400).send();
      if (ev.state) {
        await setState(ch, ev.state);
        return { ok: true };
      }
      if (!ev.parsed.messages.length && !ev.parsed.statuses.length && !ev.own.length)
        return { ok: true };
      const events = await withTenant(db, ch.tenantId, async (tx) => [
        ...(await ingestWebhook(tx, ch, ev.parsed)),
        ...(await ingestOwnMessages(tx, ch, ev.own)),
      ]);
      for (const e of events) {
        bus.publish(ch.tenantId, e);
        // Solo los mensajes del cliente despiertan al bot (no los que escribió el dueño).
        if (e.type === "message" && e.inbound) opts.onInbound?.(ch.tenantId, e.conversationId);
      }
      return { ok: true };
    },
  );
}
