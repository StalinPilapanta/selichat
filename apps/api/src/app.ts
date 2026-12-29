import { createDb, schema } from "@chatea/db";
import cors from "@fastify/cors";
import Fastify from "fastify";
import { runFollowUps } from "./agent/followups.js";
import { runSalesAgent } from "./agent/sales-agent.js";
import { AgentScheduler } from "./agent/scheduler.js";
import {
  createModelResolver,
  createTranscriberResolver,
  type ModelResolver,
  type TranscriberResolver,
} from "./ai/models.js";
import { createAuth } from "./auth.js";
import { isTenantBlocked } from "./billing/service.js";
import { runAutoCalls } from "./calls/auto.js";
import { Geocoder } from "./carriers/agencias-geo.js";
import type { Env } from "./env.js";
import { createMailer } from "./mailer.js";
import { runMetaConversions } from "./meta/conversions.js";
import { checkNovelties, refreshCourier } from "./orders/courier.js";
import {
  notifyCreated,
  notifyPackageTaken,
  notifyReassigned,
  notifyStage,
  packageTakenByDefault,
  remindPickupNow,
  runOrderNotices,
} from "./orders/notify.js";
import { checkTransfers } from "./orders/reassign.js";
import { fillOrderCosts, loadDropi, type OnStage, syncDropiStatuses } from "./orders/service.js";
import { type RateRule, rateLimit } from "./plugins/rate-limit.js";
import { RealtimeBus } from "./realtime.js";
import { adminRoutes } from "./routes/admin.js";
import { agencyRoutes } from "./routes/agency.js";
import { aiRoutes } from "./routes/ai.js";
import { authRoutes } from "./routes/auth.js";
import { billingRoutes } from "./routes/billing.js";
import { callsRoutes } from "./routes/calls.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { type ImportDeps, importRoutes } from "./routes/import.js";
import { inboxRoutes } from "./routes/inbox.js";
import { leadRoutes } from "./routes/leads.js";
import { metaRoutes } from "./routes/meta.js";
import { metaChannelRoutes } from "./routes/meta-channels.js";
import { orderRoutes } from "./routes/orders.js";
import { productRoutes } from "./routes/products.js";
import { promptRoutes } from "./routes/prompts.js";
import { spyRoutes } from "./routes/spy.js";
import { storeRoutes } from "./routes/store.js";
import { telegramRoutes } from "./routes/telegram.js";
import { tenantRoutes } from "./routes/tenant.js";
import { uploadRoutes } from "./routes/uploads.js";
import { whatsappRoutes } from "./routes/whatsapp.js";
import { whatsappQrRoutes } from "./routes/whatsapp-qr.js";
import { runLeadHousekeeping } from "./services/leads.js";
import { runCatalogSnapshots } from "./spy/service.js";
import {
  notifyCallProblem,
  notifyHandoff,
  notifyPickup,
  runTelegramSales,
} from "./telegram/alerts.js";

export interface AppDeps extends ImportDeps {
  resolveModel?: ModelResolver;
  resolveTranscriber?: TranscriberResolver;
  /** fetch hacia proveedores de IA (inyectable en pruebas). */
  providerFetch?: typeof fetch;
  /** fetch hacia la Graph API de Meta (inyectable en pruebas). */
  metaFetch?: typeof fetch;
  /** Evolution API simulada (pruebas de WhatsApp por QR). */
  evolutionFetch?: typeof fetch;
  /** fetch hacia la API de Dropi (inyectable en pruebas). */
  dropiFetch?: typeof fetch;
  /** fetch hacia ElevenLabs (llamadas con IA; inyectable en pruebas). */
  callsFetch?: typeof fetch;
  /** fetch hacia el buscador de agencias Servientrega (inyectable en pruebas). */
  agencyFetch?: typeof fetch;
  /** fetch hacia el rastreo público de Servientrega (traslados; en pruebas sin esto no se consulta). */
  trackingFetch?: typeof fetch;
  /** fetch hacia el geocodificador (OpenStreetMap); en pruebas sin esto no se geocodifica. */
  geoFetch?: typeof fetch;
  bus?: RealtimeBus;
  /** Para pruebas: acceso al scheduler del agente. */
  onScheduler?: (s: AgentScheduler) => void;
  /** Para pruebas: corre la consulta de estados de Dropi (conexiones MCP) a demanda. */
  onDropiSync?: (run: () => Promise<{ updated: number; reminders: number }>) => void;
  /** fetch hacia la API de bots de Telegram (inyectable en pruebas). */
  telegramFetch?: typeof fetch;
  /** Para pruebas: corre la pasada de avisos de venta por Telegram a demanda. */
  onTelegramPass?: (run: () => Promise<{ sent: number; failed: number }>) => void;
  /** Pruebas: la pasada de llamadas automáticas de retiro, para correrla a mano. */
  onAutoCalls?: (run: (now?: Date) => Promise<{ placed: number }>) => void;
  /** Pruebas: reglas del límite de peticiones (en test viene apagado si no se pasan). */
  rateRules?: RateRule[];
}

export async function buildApp(env: Env, deps: AppDeps = {}) {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: ["req.headers.authorization", "req.headers.cookie", "*.apiKey", "*.password"],
      transport: env.NODE_ENV === "development" ? { target: "pino-pretty" } : undefined,
    },
    trustProxy: true,
  });

  const { db, client } = createDb(env.DATABASE_URL);
  const mail = createMailer({ smtpUrl: env.SMTP_URL, from: env.EMAIL_FROM, log: app.log });
  const auth = createAuth({ env, db, mail });

  await app.register(cors, { origin: [env.WEB_URL], credentials: true });
  if (env.NODE_ENV !== "test" || deps.rateRules) rateLimit(app, deps.rateRules);

  const health = async () => {
    await client`select 1`;
    return { ok: true, mail: mail.status() };
  };
  app.get("/health", health);
  // Visible desde el dominio público (la web solo reenvía /api/*).
  app.get("/api/health", health);

  await app.register(authRoutes, { auth });
  await app.register(tenantRoutes, {
    auth,
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    fetchImpl: deps.providerFetch,
  });
  await app.register(productRoutes, { auth, db });
  await app.register(promptRoutes, { auth, db });
  await app.register(importRoutes, { auth, db, loadWorkspace: deps.loadWorkspace });
  const bus = deps.bus ?? new RealtimeBus();
  const wa = {
    encryptionKey: env.ENCRYPTION_KEY,
    graphVersion: env.WHATSAPP_GRAPH_VERSION,
    fetchImpl: deps.metaFetch,
    ...(env.EVOLUTION_URL && env.EVOLUTION_API_KEY
      ? {
          evolution: {
            url: env.EVOLUTION_URL,
            apiKey: env.EVOLUTION_API_KEY,
            fetchImpl: deps.evolutionFetch,
          },
        }
      : {}),
    ...(env.META_APP_ID && env.META_APP_SECRET && env.META_ES_CONFIG_ID
      ? {
          embeddedSignup: {
            appId: env.META_APP_ID,
            appSecret: env.META_APP_SECRET,
            configId: env.META_ES_CONFIG_ID,
          },
        }
      : {}),
  };
  const dropiBase = { encryptionKey: env.ENCRYPTION_KEY, fetchImpl: deps.dropiFetch };
  // Referencias del cliente → agencia más cercana (OpenStreetMap, 1 petición por segundo).
  const geocoder = env.NODE_ENV === "test" && !deps.geoFetch ? null : new Geocoder(deps.geoFetch);
  const agencies = env.SERVIENTREGA_URL
    ? {
        url: env.SERVIENTREGA_URL,
        encryptionKey: env.ENCRYPTION_KEY,
        fetchImpl: deps.agencyFetch,
        geocoder,
      }
    : undefined;
  // Agente logístico: avisos al cliente según el estado del pedido.
  const notifyDeps = { db, ...dropiBase, wa, bus, respectHours: env.NODE_ENV !== "test" };
  // Rastreo público de Servientrega (traslados y novedades). En pruebas, solo si se inyecta.
  const tracking = env.NODE_ENV !== "test" || deps.trackingFetch;
  const onStage: OnStage = async (tenantId, orderId, stage) => {
    // Novedad: antes del aviso se lee el motivo en el rastreo; si el paquete ya está en una
    // agencia, el pedido pasa a «En agencia» y el aviso es el de retiro.
    let notice = stage;
    if (stage === "novedad" && tracking) {
      const r = await refreshCourier(
        { db, fetchImpl: deps.trackingFetch },
        tenantId,
        orderId,
      ).catch((err) => {
        app.log.warn({ err: (err as Error).message, orderId }, "no se pudo leer el rastreo");
        return { movedToAgency: false };
      });
      if (r.movedToAgency) notice = "en_oficina";
    }
    return notifyStage(notifyDeps, tenantId, orderId, notice).catch((err) =>
      app.log.error({ err, orderId }, "falló el aviso del pedido"),
    );
  };
  // Al subir un pedido a Dropi (IA, asesor o automático): aviso «Pedido creado» al cliente.
  const dropi = {
    ...dropiBase,
    onUploaded: (tenantId: string, orderId: string) =>
      notifyCreated(notifyDeps, tenantId, orderId).catch((err) =>
        app.log.error({ err, orderId }, "falló el aviso de pedido creado"),
      ),
  };
  /** Costos de proveedor y envío de pedidos ya subidos (para su ganancia), por tienda. */
  const costsBusy = new Set<string>();
  const fillCosts = async (tenantId: string) => {
    if (costsBusy.has(tenantId)) return 0;
    costsBusy.add(tenantId);
    try {
      const n = await fillOrderCosts({ db, ...dropi }, tenantId);
      if (n) app.log.info({ tenantId, filled: n }, "costos de pedidos completados");
      return n;
    } catch (err) {
      app.log.warn({ err: (err as Error).message, tenantId }, "no se completaron los costos");
      return 0;
    } finally {
      costsBusy.delete(tenantId);
    }
  };
  const fillAllCosts = async () => {
    const tenants = await db.select({ id: schema.dropiRoutes.tenantId }).from(schema.dropiRoutes);
    for (const t of tenants) await fillCosts(t.id);
  };
  const dropiPass = async () => {
    // Los costos van aparte: si falla la consulta de estados, igual se completan.
    const r = await syncDropiStatuses({ db, ...dropi }, 40, onStage).catch((err) => {
      app.log.error({ err }, "falló la consulta de estados en Dropi");
      return { updated: 0 };
    });
    // De fondo: completar costos consulta Dropi por pedido y no debe atrasar los avisos.
    if (env.NODE_ENV !== "test") void fillAllCosts().catch(() => null);
    const { sent } = await runOrderNotices(notifyDeps);
    // Traslados de paquetes entre agencias: llegan cuando el rastreo lo muestra.
    if (tracking) {
      await checkNovelties({
        db,
        fetchImpl: deps.trackingFetch,
        log: app.log,
        onAgency: (tenantId, orderId) =>
          notifyStage(notifyDeps, tenantId, orderId, "en_oficina").catch((err) =>
            app.log.error({ err, orderId }, "falló el aviso de retiro"),
          ),
      }).catch((err) => app.log.error({ err }, "falló la revisión de novedades"));
      await checkTransfers({
        db,
        fetchImpl: deps.trackingFetch,
        log: app.log,
        onArrived: (tenantId, orderId) =>
          notifyReassigned(notifyDeps, tenantId, orderId).catch((err) =>
            app.log.error({ err, orderId }, "falló el aviso del traslado"),
          ),
      }).catch((err) => app.log.error({ err }, "falló la revisión de traslados"));
    }
    return { updated: r.updated, reminders: sent };
  };
  // Al arrancar: completar costos al minuto, sin esperar la primera pasada de estados.
  if (env.NODE_ENV !== "test")
    setTimeout(() => void fillAllCosts().catch(() => null), 60_000).unref();
  const resolveModel = deps.resolveModel ?? createModelResolver(db, env.ENCRYPTION_KEY);
  const resolveTranscriber =
    deps.resolveTranscriber ?? createTranscriberResolver(db, env.ENCRYPTION_KEY);
  const scheduler = new AgentScheduler(
    async (tenantId, conversationId) => {
      // Prueba terminada sin pago: los mensajes llegan a la bandeja, pero la IA no responde.
      if (await isTenantBlocked(db, tenantId)) return;
      return runSalesAgent(
        {
          db,
          wa,
          bus,
          resolveModel,
          resolveTranscriber,
          dropi,
          agencies,
          geocoder,
          log: app.log,
          typingPaceMs: env.NODE_ENV === "test" ? 0 : 25,
          // «Ya retiró» o foto del comprobante → aviso por Telegram (si la tienda lo activó).
          onPickup: (e) =>
            notifyPickup(
              {
                db,
                encryptionKey: env.ENCRYPTION_KEY,
                webUrl: env.WEB_URL,
                fetchImpl: deps.telegramFetch,
              },
              e,
            ),
          // Cancelación, queja o paso a humano → aviso por Telegram (si la tienda lo activó).
          onHandoff: (e) =>
            notifyHandoff(
              {
                db,
                encryptionKey: env.ENCRYPTION_KEY,
                webUrl: env.WEB_URL,
                fetchImpl: deps.telegramFetch,
              },
              e,
            ),
        },
        tenantId,
        conversationId,
      );
    },
    env.AGENT_DEBOUNCE_MS,
    (e, conversationId) =>
      app.log.error({ err: e, conversationId }, "error en el turno del agente"),
  );
  deps.onScheduler?.(scheduler);
  deps.onDropiSync?.(dropiPass);
  // Recordatorios automáticos (Catálogo → Seguimiento). Una pasada a la vez.
  let followUpsBusy = false;
  const followUpsTimer =
    env.FOLLOWUPS_INTERVAL_MS > 0 && env.NODE_ENV !== "test"
      ? setInterval(async () => {
          if (followUpsBusy) return;
          followUpsBusy = true;
          try {
            await runFollowUps({ db, wa, bus, resolveModel, log: app.log });
            // Interesados que no volvieron a escribir → perdidos («No responde»).
            await runLeadHousekeeping(db);
          } catch (err) {
            app.log.error({ err }, "falló la pasada de recordatorios");
          }
          try {
            // Ventas de anuncios de clic a WhatsApp → Meta (solo tiendas que lo activaron).
            await runMetaConversions({ db, wa });
          } catch (err) {
            app.log.error({ err }, "falló el reporte de ventas a Meta");
          } finally {
            followUpsBusy = false;
          }
        }, env.FOLLOWUPS_INTERVAL_MS)
      : null;
  followUpsTimer?.unref();
  // Estados de Dropi (conexiones por cuenta/MCP, sin webhook) y recordatorios de retiro.
  let dropiSyncBusy = false;
  const dropiSyncTimer =
    env.DROPI_SYNC_INTERVAL_MS > 0 && env.NODE_ENV !== "test"
      ? setInterval(async () => {
          if (dropiSyncBusy) return;
          dropiSyncBusy = true;
          try {
            await dropiPass();
          } catch (err) {
            app.log.error({ err }, "falló la consulta de estados en Dropi");
          } finally {
            dropiSyncBusy = false;
          }
        }, env.DROPI_SYNC_INTERVAL_MS)
      : null;
  dropiSyncTimer?.unref();
  // Espía de productos: foto diaria del stock del catálogo de Dropi (revisa cada hora si ya
  // se tomó la de hoy; la primera pasada empieza al minuto de arrancar).
  let spyBusy = false;
  const snapshotNow = () => {
    if (spyBusy || env.NODE_ENV === "test") return;
    spyBusy = true;
    runCatalogSnapshots({ db, ...dropiBase })
      .then((r) => {
        if (r.length) app.log.info({ snapshots: r }, "foto del catálogo de Dropi guardada");
      })
      .catch((err) => app.log.error({ err }, "falló la foto del catálogo de Dropi"))
      .finally(() => {
        spyBusy = false;
      });
  };
  const spyTimer = env.NODE_ENV !== "test" ? setInterval(snapshotNow, 3600_000) : null;
  spyTimer?.unref();
  const spyFirst = env.NODE_ENV !== "test" ? setTimeout(snapshotNow, 60_000) : null;
  spyFirst?.unref();
  // Avisos por Telegram (ventas, novedades y resúmenes): cada 20 s, una pasada a la vez.
  const telegramDeps = {
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    webUrl: env.WEB_URL,
    fetchImpl: deps.telegramFetch,
  };
  let telegramBusy = false;
  const telegramTimer =
    env.NODE_ENV !== "test"
      ? setInterval(async () => {
          if (telegramBusy) return;
          telegramBusy = true;
          try {
            await runTelegramSales(telegramDeps);
          } catch (err) {
            app.log.error({ err }, "falló el aviso de ventas por Telegram");
          } finally {
            telegramBusy = false;
          }
        }, 20_000)
      : null;
  telegramTimer?.unref();
  deps.onTelegramPass?.(() => runTelegramSales(telegramDeps));
  // Llamadas automáticas de retiro en agencia: cada 5 min, una pasada a la vez.
  const autoCallsDeps = {
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    fetchImpl: deps.callsFetch,
    wa,
    bus,
    log: app.log,
  };
  let autoCallsBusy = false;
  const autoCallsTimer =
    env.NODE_ENV !== "test"
      ? setInterval(async () => {
          if (autoCallsBusy) return;
          autoCallsBusy = true;
          try {
            await runAutoCalls(autoCallsDeps);
          } catch (err) {
            app.log.error({ err }, "falló la pasada de llamadas automáticas");
          } finally {
            autoCallsBusy = false;
          }
        }, 5 * 60_000)
      : null;
  autoCallsTimer?.unref();
  deps.onAutoCalls?.((now) => runAutoCalls(autoCallsDeps, now));
  await app.register(whatsappRoutes, {
    auth,
    db,
    bus,
    wa,
    publicBaseUrl: env.WEB_URL,
    onInbound: (t, c) => scheduler.schedule(t, c),
  });
  await app.register(whatsappQrRoutes, {
    auth,
    db,
    bus,
    wa,
    publicBaseUrl: env.EVOLUTION_WEBHOOK_URL || env.WEB_URL,
    onInbound: (t, c) => scheduler.schedule(t, c),
  });
  await app.register(metaChannelRoutes, {
    auth,
    db,
    bus,
    wa,
    publicBaseUrl: env.WEB_URL,
    onInbound: (t, c) => scheduler.schedule(t, c),
    ...(env.META_APP_ID && env.META_APP_SECRET
      ? {
          platform: {
            appId: env.META_APP_ID,
            appSecret: env.META_APP_SECRET,
            loginConfigId: env.META_MSG_CONFIG_ID,
          },
        }
      : {}),
  });
  await app.register(metaRoutes, { auth, db, wa });
  const platform = { mail, adminEmails: env.PLATFORM_ADMIN_EMAILS, webUrl: env.WEB_URL };
  await app.register(billingRoutes, { auth, db, ...platform });
  await app.register(adminRoutes, { auth, db, ...platform, wa, uploadDir: env.UPLOAD_DIR });
  await app.register(orderRoutes, {
    auth,
    db,
    dropi,
    publicBaseUrl: env.WEB_URL,
    agencyUrl: env.SERVIENTREGA_URL,
    geocoder,
    onStage,
    onWebOrder: (tenantId, conversationId) => {
      if (conversationId) bus.publish(tenantId, { type: "conversation", conversationId });
    },
  });
  await app.register(storeRoutes, { auth, db, wa, bus });
  await app.register(agencyRoutes, {
    auth,
    db,
    remind: (tenantId, orderId) => remindPickupNow(notifyDeps, tenantId, orderId),
    onPickup: (e) => notifyPickup(telegramDeps, e),
    reuseDays: async (tenantId) =>
      (await loadDropi(notifyDeps, tenantId))?.config.options.reuseAgencyDays ?? 3,
    onReassigned: (tenantId, orderId) => notifyReassigned(notifyDeps, tenantId, orderId),
    onPackageTaken: (tenantId, orderId) => notifyPackageTaken(notifyDeps, tenantId, orderId),
    packageTakenByDefault: (tenantId) => packageTakenByDefault(notifyDeps, tenantId),
  });
  await app.register(callsRoutes, {
    auth,
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    publicBaseUrl: env.WEB_URL,
    uploadDir: env.UPLOAD_DIR,
    fetchImpl: deps.callsFetch,
    onPickup: (e) => notifyPickup(telegramDeps, e),
    onProblem: (e) => notifyCallProblem(telegramDeps, e),
  });
  await app.register(inboxRoutes, { auth, db, bus, wa, uploadDir: env.UPLOAD_DIR });
  await app.register(leadRoutes, { auth, db, bus });
  await app.register(dashboardRoutes, {
    auth,
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    // Al mirar el Inicio se completan los costos que falten (de fondo, sin esperar).
    fillCosts: env.NODE_ENV === "test" ? undefined : fillCosts,
  });
  await app.register(telegramRoutes, {
    auth,
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    fetchImpl: deps.telegramFetch,
  });
  await app.register(spyRoutes, {
    auth,
    db,
    encryptionKey: env.ENCRYPTION_KEY,
    snapshotNow,
  });
  await app.register(uploadRoutes, {
    auth,
    db,
    uploadDir: env.UPLOAD_DIR,
    publicBaseUrl: env.WEB_URL,
  });
  await app.register(aiRoutes, {
    auth,
    db,
    resolveModel,
    uploadDir: env.UPLOAD_DIR,
    // El simulador no escribe al cliente: sin aviso de pedido creado.
    sim: { dropi: dropiBase, agencies },
  });

  app.addHook("onClose", async () => {
    scheduler.stop();
    if (followUpsTimer) clearInterval(followUpsTimer);
    if (dropiSyncTimer) clearInterval(dropiSyncTimer);
    if (spyTimer) clearInterval(spyTimer);
    if (spyFirst) clearTimeout(spyFirst);
    if (telegramTimer) clearInterval(telegramTimer);
    if (autoCallsTimer) clearInterval(autoCallsTimer);
    await client.end();
  });
  return app;
}
