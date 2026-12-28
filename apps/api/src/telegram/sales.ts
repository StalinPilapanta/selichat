/**
 * Avisos de venta por Telegram (Integraciones → Telegram), tienda por tienda.
 *
 * Cada pasada recorre las tiendas con el aviso activo y manda una ficha «🔔 NUEVA VENTA» por
 * cada pedido creado después de activarlo (IA, tienda web o asesor). El historial del pedido
 * guarda el resultado (fuente «telegram»): un pedido avisado no se vuelve a enviar y uno que
 * falla se reintenta hasta MAX_ATTEMPTS veces. El token del bot se guarda cifrado.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { agencyLabel, decryptSecret, encryptSecret, PICKUP_STATUS } from "@chatea/shared";
import { and, desc, eq, gte, ne, sql } from "drizzle-orm";

import { hasAddon } from "../billing/service.js";
import { type AgencyOrder, agencySummary, listAgencyOrders } from "../orders/agency.js";

const { orders, orderEvents, integrations, tenantSettings, organization, telegramTenants } = schema;

/** Marca o desmarca la tienda para la tarea periódica (tabla sin RLS). */
export async function setTelegramActive(db: Database, tenantId: string, active: boolean) {
  if (active) await db.insert(telegramTenants).values({ tenantId }).onConflictDoNothing();
  else await db.delete(telegramTenants).where(eq(telegramTenants.tenantId, tenantId));
}

export interface TelegramConfig {
  botToken: string;
  /** Chats que reciben el aviso (usuarios o grupos). */
  chatIds: string[];
  enabled: boolean;
  /** Desde cuándo se avisa: los pedidos anteriores no se envían. */
  activatedAt: string | null;
  /** @usuario del bot (para mostrarlo en el panel). */
  botName?: string;
  /** Último día (AAAA-MM-DD local) en que se envió el resumen de pedidos en agencia. */
  agencyDay?: string;
  /** Último día (AAAA-MM-DD local) en que se envió el resumen diario de ventas y leads. */
  summaryDay?: string;
  /** Qué avisos se mandan (los que faltan van activos). */
  alerts: TelegramAlerts;
}

/** Avisos que se pueden prender o apagar uno por uno en el panel. */
export const ALERT_KINDS = [
  "ventas",
  "cancelados",
  "cancelaciones",
  "humano",
  "quejas",
  "novedades",
  "retiros",
  "resumen",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type TelegramAlerts = Record<AlertKind, boolean>;

const readAlerts = (raw: unknown): TelegramAlerts => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<AlertKind, unknown>>;
  return Object.fromEntries(ALERT_KINDS.map((k) => [k, r[k] !== false])) as TelegramAlerts;
};

export interface TelegramDeps {
  db: Database;
  encryptionKey: string;
  /** Dirección del panel para el enlace «Ver pedido». */
  webUrl: string;
  fetchImpl?: typeof fetch;
}

export const KIND = "telegram";
/** Intentos fallidos por pedido antes de dejarlo (el error queda en el historial). */
export const MAX_ATTEMPTS = 3;
/** Pedidos más viejos que esto no se avisan (aunque estén después de activar). */
const MAX_AGE_MS = 24 * 3600_000;

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

export const readTelegram = (enc: string, key: string): TelegramConfig => {
  const raw = JSON.parse(decryptSecret(enc, key)) as Partial<TelegramConfig>;
  return {
    botToken: raw.botToken ?? "",
    chatIds: Array.isArray(raw.chatIds) ? raw.chatIds.map(String) : [],
    enabled: raw.enabled === true,
    activatedAt: raw.activatedAt ?? null,
    botName: raw.botName,
    agencyDay: raw.agencyDay,
    summaryDay: raw.summaryDay,
    alerts: readAlerts(raw.alerts),
  };
};
export const writeTelegram = (cfg: TelegramConfig, key: string) =>
  encryptSecret(JSON.stringify(cfg), key);

/** Llamada a la API de bots de Telegram. */
export async function telegramCall<T = unknown>(
  token: string,
  method: string,
  body: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new TelegramError("No se pudo conectar con Telegram.");
  }
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean;
    result?: T;
    description?: string;
  } | null;
  if (!data?.ok)
    throw new TelegramError(
      res.status === 401 || res.status === 404
        ? "El token del bot no es válido (revísalo en @BotFather)."
        : res.status === 403
          ? "El bot no puede escribir en ese chat: abre el bot y pulsa «Iniciar» (o agrégalo al grupo)."
          : res.status === 400 && /chat not found/i.test(data?.description ?? "")
            ? "Ese chat no existe para el bot: escríbele /start al bot desde ese chat."
            : `Telegram respondió: ${data?.description ?? `HTTP ${res.status}`}`,
      res.status,
    );
  return data.result as T;
}

export const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

type OrderRow = typeof orders.$inferSelect;

const SOURCE_LABEL: Record<string, string> = {
  ia: "🤖 Cerrada por la IA",
  web: "🌐 Tienda web",
  humano: "🧑‍💼 Creada por un asesor",
};

/** Ficha de la venta (HTML de Telegram), al estilo del aviso de Chatea Pro. */
export function saleMessage(o: OrderRow, ctx: { tienda: string; webUrl: string }) {
  const c = o.customer;
  const nombre = [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
  const productos = o.items
    .map((i) => `${i.quantity}× ${i.name}${i.variant ? ` (${i.variant})` : ""}`)
    .join(", ");
  const total = `$${Number(o.total).toFixed(2)}`;
  const cobro = o.rateType === "CON RECAUDO" ? "contra entrega" : "ya pagado";
  const domicilio = [c.direccion, (c.referencia ?? "").replace(/\s*·?\s*Ubicación GPS: \S+/g, "")]
    .map((x) => x?.trim())
    .filter(Boolean)
    .join(" · ");
  const entrega = c.agencia
    ? `🏢 Retiro en ${agencyLabel(c.agencia)}`
    : domicilio
      ? `🏠 ${domicilio}`
      : "";
  const link = `${ctx.webUrl.replace(/\/$/, "")}/panel/pedidos?pedido=${o.id}`;
  return [
    `🔔 <b>NUEVA VENTA</b>${ctx.tienda ? ` · ${esc(ctx.tienda)}` : ""}`,
    "",
    `👤 <b>${esc(nombre)}</b>`,
    c.telefono ? `📲 ${esc(localPhone(c.telefono))}` : "",
    `🛍️ ${esc(productos || "—")}`,
    `💵 <b>${total}</b> · ${cobro}`,
    `📍 ${esc([c.ciudad, c.provincia].filter(Boolean).join(", ") || "—")}`,
    esc(entrega),
    SOURCE_LABEL[o.source] ?? "",
    "",
    `<a href="${esc(link)}">Ver pedido en Selichat</a>`,
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

/** Envía un texto a todos los chats configurados. Falla si no llegó a ninguno. */
export async function sendToChats(
  cfg: Pick<TelegramConfig, "botToken" | "chatIds">,
  text: string,
  fetchImpl: typeof fetch = fetch,
) {
  const errors: string[] = [];
  let ok = 0;
  for (const chatId of cfg.chatIds) {
    try {
      await telegramCall(
        cfg.botToken,
        "sendMessage",
        { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true },
        fetchImpl,
      );
      ok++;
    } catch (e) {
      errors.push(`${chatId}: ${(e as Error).message}`);
    }
  }
  if (!ok) throw new TelegramError(errors.join(" · ") || "No hay chats configurados.");
  return { ok, errors };
}

export async function loadTelegram(
  deps: Pick<TelegramDeps, "db" | "encryptionKey">,
  tenantId: string,
  /** La pantalla de configuración la lee aunque no tenga el complemento (para ofrecerlo). */
  opts: { ignoreAddon?: boolean } = {},
) {
  // Sin el complemento de Telegram no sale ningún aviso.
  if (!opts.ignoreAddon && !(await hasAddon(deps.db, tenantId, "telegram"))) return null;
  const [row] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.kind, KIND)).limit(1),
  );
  return row ? readTelegram(row.configEnc, deps.encryptionKey) : null;
}

export async function storeName(db: Database, tenantId: string) {
  const [s] = await withTenant(db, tenantId, (tx) =>
    tx.select({ brand: tenantSettings.brandName }).from(tenantSettings).limit(1),
  );
  if (s?.brand?.trim()) return s.brand.trim();
  const [org] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, tenantId));
  return org?.name ?? "";
}

/** Avisa las ventas nuevas de una tienda. */
export async function notifyTenantSales(deps: TelegramDeps, tenantId: string, now = new Date()) {
  const cfg = await loadTelegram(deps, tenantId).catch(() => null);
  if (!cfg?.enabled || !cfg.alerts.ventas || !cfg.botToken || !cfg.chatIds.length)
    return { sent: 0, failed: 0 };
  if (!cfg.activatedAt) return { sent: 0, failed: 0 };
  const since = new Date(Math.max(Date.parse(cfg.activatedAt), now.getTime() - MAX_AGE_MS));
  const rows = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select()
      .from(orders)
      .where(
        and(
          gte(orders.createdAt, since),
          ne(orders.stage, "cancelado"),
          // Solo cuentan los avisos de venta (los de novedad llevan payload.tipo).
          sql`not exists (select 1 from ${orderEvents} e where e.order_id = ${orders.id}
                and e.source = 'telegram' and coalesce(e.payload->>'tipo', 'venta') = 'venta'
                and e.payload->>'enviado' = 'true')`,
          sql`(select count(*) from ${orderEvents} e where e.order_id = ${orders.id}
                and e.source = 'telegram'
                and coalesce(e.payload->>'tipo', 'venta') = 'venta') < ${MAX_ATTEMPTS}`,
        ),
      )
      .orderBy(desc(orders.createdAt))
      .limit(50),
  );
  if (!rows.length) return { sent: 0, failed: 0 };
  const tienda = await storeName(deps.db, tenantId);
  let sent = 0;
  let failed = 0;
  // Del más viejo al más nuevo: llegan a Telegram en el orden en que se vendieron.
  for (const o of rows.reverse()) {
    let message = "Aviso de venta enviado por Telegram.";
    let enviado = true;
    try {
      const r = await sendToChats(
        cfg,
        saleMessage(o, { tienda, webUrl: deps.webUrl }),
        deps.fetchImpl,
      );
      if (r.errors.length) message += ` No llegó a: ${r.errors.join(" · ")}`;
      sent++;
    } catch (e) {
      enviado = false;
      failed++;
      message = `Falló el aviso de venta por Telegram: ${(e as Error).message}`;
    }
    await withTenant(deps.db, tenantId, (tx) =>
      tx.insert(orderEvents).values({
        orderId: o.id,
        source: "telegram",
        stage: o.stage,
        message: message.slice(0, 500),
        payload: { aviso: "telegram", enviado },
      }),
    );
    // Token inválido: fallaría igual con todos los pedidos de la tienda.
    if (!enviado && /token del bot no es válido/.test(message)) break;
  }
  return { sent, failed };
}

/** Ecuador sin el 593 (pedidos guardados antes de normalizar el teléfono). */
export const localPhone = (t: string) => {
  const d = t.replace(/\D/g, "");
  return d.startsWith("593") && d.length === 12 ? d.slice(3) : t;
};

export async function tenantTimezone(db: Database, tenantId: string) {
  const [st] = await withTenant(db, tenantId, (tx) =>
    tx.select({ timezone: tenantSettings.timezone }).from(tenantSettings).limit(1),
  );
  return st?.timezone ?? "America/Guayaquil";
}

/** Día (AAAA-MM-DD) y hora (0-23) en la zona horaria de la tienda. */
export function localClock(timeZone: string, now: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

/** Hora local a partir de la cual sale el resumen diario de pedidos en agencia. */
const AGENCY_SUMMARY_HOUR = 8;

/** Texto del resumen: totales y los pedidos que llevan más días sin retirarse. */
export function agencyMessage(list: AgencyOrder[], ctx: { tienda: string; webUrl: string }) {
  const s = agencySummary(list);
  const top = list.filter((o) => o.status !== "no_quiere").slice(0, 10);
  const mark = (o: AgencyOrder) => ((o.left ?? 9) <= 2 ? "🔴" : (o.days ?? 0) >= 3 ? "🟡" : "⚪");
  const lines = [
    `📦 <b>Pedidos en agencia</b>${ctx.tienda ? ` · ${esc(ctx.tienda)}` : ""}`,
    `En agencia: <b>${s.total}</b> · Por devolverse (2 días o menos): <b>${s.atRisk}</b>`,
    `Sin contactar: <b>${s.uncontacted}</b> · Por cobrar: <b>$${s.toCollect}</b>`,
    "",
    ...top.map(
      (o) =>
        `${mark(o)} <b>${o.days ?? "?"} d</b> · ${esc(o.name)} · ${esc(localPhone(o.phone))} · ${esc(o.agencyName)} · ${esc(PICKUP_STATUS[o.status])}`,
    ),
  ];
  if (list.length > top.length) lines.push(`… y ${list.length - top.length} más.`);
  lines.push(
    "",
    `<a href="${ctx.webUrl}/panel/pedidos?vista=agencia">Abrir la lista en Selichat</a>`,
  );
  return lines.join("\n");
}

/**
 * Resumen diario de pedidos en agencia: una vez por día, desde las 8:00 de la tienda. Si no
 * hay pedidos en agencia no se envía nada (pero el día queda marcado).
 */
export async function notifyAgencySummary(deps: TelegramDeps, tenantId: string, now = new Date()) {
  const cfg = await loadTelegram(deps, tenantId);
  if (!cfg?.enabled || !cfg.botToken || !cfg.chatIds.length) return false;
  const { day, hour } = localClock(await tenantTimezone(deps.db, tenantId), now);
  if (hour < AGENCY_SUMMARY_HOUR || cfg.agencyDay === day) return false;

  const list = await withTenant(deps.db, tenantId, (tx) => listAgencyOrders(tx, now.getTime()));
  let sent = false;
  if (list.length) {
    const tienda = await storeName(deps.db, tenantId);
    await sendToChats(cfg, agencyMessage(list, { tienda, webUrl: deps.webUrl }), deps.fetchImpl);
    sent = true;
  }
  await patchTelegram(deps, tenantId, { agencyDay: day });
  return sent;
}

/** Guarda cambios en la configuración releyéndola (no pisa lo que cambió en el panel). */
export async function patchTelegram(
  deps: Pick<TelegramDeps, "db" | "encryptionKey">,
  tenantId: string,
  patch: Partial<TelegramConfig>,
) {
  const cfg = await loadTelegram(deps, tenantId);
  if (!cfg) return;
  await withTenant(deps.db, tenantId, (tx) =>
    tx
      .update(integrations)
      .set({ configEnc: writeTelegram({ ...cfg, ...patch }, deps.encryptionKey) })
      .where(eq(integrations.kind, KIND)),
  );
}
