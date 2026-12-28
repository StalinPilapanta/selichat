/**
 * Integraciones → Telegram: avisos a uno o varios chats de Telegram (ventas, cancelaciones,
 * paso a humano, quejas, novedades de envío y resumen diario; cada uno se puede apagar).
 * El token del bot se guarda cifrado y nunca vuelve al panel (solo enmascarado).
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { maskSecret } from "@chatea/shared";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { requireTenant } from "../plugins/tenant.js";
import {
  ALERT_KINDS,
  KIND,
  loadTelegram,
  sendToChats,
  setTelegramActive,
  storeName,
  type TelegramConfig,
  TelegramError,
  telegramCall,
  writeTelegram,
} from "../telegram/sales.js";

const { integrations, auditLog, orderEvents, orders } = schema;

const chatId = z
  .string()
  .trim()
  .regex(/^(-?\d{3,20}|@[A-Za-z0-9_]{5,32})$/, "El chat ID es un número (p. ej. 123456789).");
const body = z.object({
  /** Vacío = se mantiene el token guardado. */
  botToken: z.string().trim().max(100).optional(),
  chatIds: z.array(chatId).max(10),
  enabled: z.boolean(),
  /** Avisos uno por uno (lo que no venga se mantiene como estaba). */
  alerts: z
    .object(Object.fromEntries(ALERT_KINDS.map((k) => [k, z.boolean().optional()])))
    .optional(),
});
const testBody = z.object({
  botToken: z.string().trim().max(100).optional(),
  chatIds: z.array(chatId).max(10).optional(),
});

export async function telegramRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; encryptionKey: string; fetchImpl?: typeof fetch },
) {
  const { auth, db, encryptionKey } = opts;
  const admins = requireTenant(auth, db, ["owner", "admin"]);
  const deps = { db, encryptionKey };

  app.get("/api/integrations/telegram", { preHandler: admins }, async (req) => {
    const cfg = await loadTelegram(deps, req.ctx.tenantId, { ignoreAddon: true });
    const recent = await withTenant(db, req.ctx.tenantId, (tx) =>
      tx
        .select({
          orderId: orderEvents.orderId,
          message: orderEvents.message,
          payload: orderEvents.payload,
          createdAt: orderEvents.createdAt,
          customer: orders.customer,
          total: orders.total,
          currency: orders.currency,
        })
        .from(orderEvents)
        .innerJoin(orders, eq(orders.id, orderEvents.orderId))
        .where(eq(orderEvents.source, "telegram"))
        .orderBy(desc(orderEvents.createdAt))
        .limit(10),
    );
    return {
      connected: Boolean(cfg?.botToken),
      enabled: cfg?.enabled ?? false,
      chatIds: cfg?.chatIds ?? [],
      botName: cfg?.botName ?? null,
      tokenHint: cfg?.botToken ? maskSecret(cfg.botToken) : null,
      activatedAt: cfg?.activatedAt ?? null,
      alerts: cfg?.alerts ?? Object.fromEntries(ALERT_KINDS.map((k) => [k, true])),
      recent: recent.map((r) => ({
        orderId: r.orderId,
        tipo: (r.payload as { tipo?: string } | null)?.tipo ?? "venta",
        ok: (r.payload as { enviado?: boolean } | null)?.enviado === true,
        message: r.message,
        createdAt: r.createdAt,
        customer: [r.customer.nombre, r.customer.apellido].filter(Boolean).join(" "),
        total: r.total,
        currency: r.currency,
      })),
    };
  });

  /** Valida el token con Telegram y devuelve el @usuario del bot. */
  async function botNameOf(token: string) {
    const me = await telegramCall<{ username?: string }>(token, "getMe", {}, opts.fetchImpl);
    return me.username ?? "";
  }

  app.put("/api/integrations/telegram", { preHandler: admins }, async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        message: parsed.error.issues[0]?.message,
        issues: parsed.error.issues,
      });
    const { tenantId, userId } = req.ctx;
    const prev = await loadTelegram(deps, tenantId, { ignoreAddon: true });
    const token = parsed.data.botToken || prev?.botToken || "";
    if (!token)
      return reply
        .code(400)
        .send({ error: "falta_token", message: "Pega el token del bot (te lo da @BotFather)." });
    const chatIds = [...new Set(parsed.data.chatIds)];
    if (parsed.data.enabled && !chatIds.length)
      return reply
        .code(400)
        .send({ error: "falta_chat", message: "Agrega al menos un chat que reciba los avisos." });
    let botName = prev?.botName ?? "";
    if (!prev || token !== prev.botToken) {
      try {
        botName = await botNameOf(token);
      } catch (e) {
        if (e instanceof TelegramError)
          return reply.code(422).send({ error: "telegram_rechazo", message: e.message });
        throw e;
      }
    }
    const cfg: TelegramConfig = {
      botToken: token,
      chatIds,
      enabled: parsed.data.enabled,
      // Al activar se avisa desde ese momento: las ventas anteriores no se mandan.
      activatedAt: parsed.data.enabled
        ? prev?.enabled && prev.activatedAt
          ? prev.activatedAt
          : new Date().toISOString()
        : null,
      botName,
      agencyDay: prev?.agencyDay,
      summaryDay: prev?.summaryDay,
      alerts: Object.fromEntries(
        ALERT_KINDS.map((k) => [k, parsed.data.alerts?.[k] ?? prev?.alerts[k] ?? true]),
      ) as TelegramConfig["alerts"],
    };
    const configEnc = writeTelegram(cfg, encryptionKey);
    await withTenant(db, tenantId, async (tx) => {
      const [row] = await tx
        .select({ id: integrations.id })
        .from(integrations)
        .where(eq(integrations.kind, KIND));
      const status = cfg.enabled ? "active" : "inactive";
      if (row)
        await tx.update(integrations).set({ configEnc, status }).where(eq(integrations.id, row.id));
      else await tx.insert(integrations).values({ kind: KIND, configEnc, status });
      await tx.insert(auditLog).values({ actorUserId: userId, action: "telegram.guardar" });
    });
    await setTelegramActive(db, tenantId, cfg.enabled);
    return { ok: true, botName, enabled: cfg.enabled };
  });

  /** Mensaje de prueba con lo escrito en el formulario (o lo guardado). */
  app.post("/api/integrations/telegram/test", { preHandler: admins }, async (req, reply) => {
    const parsed = testBody.safeParse(req.body ?? {});
    if (!parsed.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        message: parsed.error.issues[0]?.message,
      });
    const prev = await loadTelegram(deps, req.ctx.tenantId, { ignoreAddon: true });
    const botToken = parsed.data.botToken || prev?.botToken || "";
    const chatIds = parsed.data.chatIds?.length ? parsed.data.chatIds : (prev?.chatIds ?? []);
    if (!botToken || !chatIds.length)
      return reply
        .code(400)
        .send({ error: "faltan_datos", message: "Falta el token del bot o el chat ID." });
    const tienda = await storeName(db, req.ctx.tenantId);
    try {
      const r = await sendToChats(
        { botToken, chatIds },
        `✅ <b>Selichat conectado</b>${tienda ? ` · ${tienda}` : ""}\n` +
          "Aquí te avisaremos las ventas, pedidos cancelados, chats que pasan a un asesor, quejas, " +
          "retiros que Servientrega no registró, novedades de envío y el resumen del día.",
        opts.fetchImpl,
      );
      return { ok: true, sent: r.ok, errors: r.errors };
    } catch (e) {
      if (e instanceof TelegramError)
        return reply.code(422).send({ error: "telegram_rechazo", message: e.message });
      throw e;
    }
  });

  /**
   * Chats que le escribieron al bot hace poco (para no tener que buscar el chat ID).
   * Si otro programa ya lee los mensajes del bot (p. ej. el bot de ventas), Telegram no deja.
   */
  app.post("/api/integrations/telegram/chats", { preHandler: admins }, async (req, reply) => {
    const parsed = testBody.safeParse(req.body ?? {});
    const prev = await loadTelegram(deps, req.ctx.tenantId, { ignoreAddon: true });
    const botToken = (parsed.success && parsed.data.botToken) || prev?.botToken || "";
    if (!botToken)
      return reply
        .code(400)
        .send({ error: "falta_token", message: "Pega primero el token del bot." });
    type Update = {
      message?: {
        chat?: {
          id: number;
          type: string;
          title?: string;
          first_name?: string;
          last_name?: string;
          username?: string;
        };
      };
      my_chat_member?: { chat?: { id: number; type: string; title?: string } };
    };
    try {
      const updates = await telegramCall<Update[]>(
        botToken,
        "getUpdates",
        { limit: 50, timeout: 0 },
        opts.fetchImpl,
      );
      const chats = new Map<string, { id: string; name: string; type: string }>();
      for (const u of updates) {
        const c = u.message?.chat ?? u.my_chat_member?.chat;
        if (!c) continue;
        const name =
          ("title" in c && c.title) ||
          ["first_name" in c ? c.first_name : "", "last_name" in c ? c.last_name : ""]
            .filter(Boolean)
            .join(" ") ||
          String(c.id);
        chats.set(String(c.id), { id: String(c.id), name, type: c.type });
      }
      return { chats: [...chats.values()] };
    } catch (e) {
      if (e instanceof TelegramError)
        return reply.code(422).send({
          error: "telegram_rechazo",
          message:
            e.status === 409
              ? "Otro programa ya lee los mensajes de este bot (por ejemplo, el bot de ventas). Usa el chat ID que ya tienes ahí, o pídeselo a @userinfobot en Telegram."
              : e.message,
        });
      throw e;
    }
  });

  app.delete("/api/integrations/telegram", { preHandler: admins }, async (req) => {
    await withTenant(db, req.ctx.tenantId, async (tx) => {
      await tx.delete(integrations).where(eq(integrations.kind, KIND));
      await tx.insert(auditLog).values({ actorUserId: req.ctx.userId, action: "telegram.quitar" });
    });
    await setTelegramActive(db, req.ctx.tenantId, false);
    return { ok: true };
  });
}
