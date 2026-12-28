/**
 * Avisos de gestión por Telegram (además del aviso de venta):
 *
 * - Cancelación, queja o paso a humano: cuando la IA pasa la conversación a un asesor, con el
 *   motivo que eligió (handoff_to_human) y el enlace para abrir la conversación en la bandeja.
 * - Pedido cancelado: cuando un pedido pasa a cancelado (un asesor desde el panel, Dropi o un
 *   apartado vencido), una sola vez por pedido, con la ficha y el enlace a la conversación.
 * - Ya retiró: el cliente dice que retiró en la agencia pero Servientrega no lo registró. Al
 *   momento, con la guía y un enlace para escribirle por WhatsApp a esa agencia (si su teléfono
 *   es celular) con el mensaje listo. Otro aviso si después manda la foto del comprobante.
 * - Novedad de envío: cada novedad que reporta Dropi (dirección no encontrada, cliente ausente,
 *   rechazo…), una sola vez por evento; queda en el historial del pedido (payload.tipo).
 * - Resumen diario: ventas, leads nuevos y pendientes del día, una vez por día a las 20:00
 *   de la tienda.
 *
 * Cada aviso se puede apagar en Integraciones → Telegram (config.alerts).
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { ORDER_STAGES } from "@chatea/shared";
import { type AnyColumn, and, desc, eq, gte, isNull, ne, sql } from "drizzle-orm";

import type { HandoffMotivo } from "../agent/engine.js";
import { agencyFromRegistro, agencyName, agencyWhatsapp } from "../carriers/agency-info.js";
import {
  type AlertKind,
  esc,
  loadTelegram,
  localClock,
  localPhone,
  MAX_ATTEMPTS,
  notifyAgencySummary,
  notifyTenantSales,
  patchTelegram,
  sendToChats,
  storeName,
  type TelegramDeps,
  tenantTimezone,
} from "./sales.js";

const { orders, orderEvents, conversations, contacts, messages, telegramTenants } = schema;

/** Hora local en que sale el resumen del día. */
export const DAILY_SUMMARY_HOUR = 20;
/** Novedades más viejas que esto no se avisan (p. ej. al activar el aviso). */
const NOVEDAD_MAX_AGE_MS = 24 * 3600_000;

const panel = (webUrl: string) => `${webUrl.replace(/\/$/, "")}/panel`;
const money = (n: number | string) => `$${Number(n).toFixed(2)}`;

/** Motivo del paso a humano → aviso que lo controla y cómo se titula. */
const HANDOFF_ALERT: Record<HandoffMotivo, { kind: AlertKind; title: string; hint: string }> = {
  cancelacion: {
    kind: "cancelaciones",
    title: "🚫 <b>QUIERE CANCELAR SU PEDIDO</b>",
    hint: "La IA quedó en pausa en este chat: gestiona la cancelación (o recupera la venta).",
  },
  queja: {
    kind: "quejas",
    title: "⚠️ <b>QUEJA DE UN CLIENTE</b>",
    hint: "La IA quedó en pausa en este chat: respóndele tú.",
  },
  asesor: {
    kind: "humano",
    title: "🙋 <b>PIDE HABLAR CON UN ASESOR</b>",
    hint: "La IA quedó en pausa en este chat: respóndele tú.",
  },
  otro: {
    kind: "humano",
    title: "🙋 <b>LA IA PASÓ EL CHAT A UN HUMANO</b>",
    hint: "La IA quedó en pausa en este chat: respóndele tú.",
  },
};

export interface HandoffAlert {
  motivo: HandoffMotivo;
  reason: string;
  tienda: string;
  webUrl: string;
  conversationId: string;
  cliente: { nombre: string; telefono: string };
  /** Último mensaje del cliente. */
  ultimo?: string;
  pedido?: { id: string; productos: string; total: string; etapa: string } | null;
}

export function handoffMessage(a: HandoffAlert) {
  const h = HANDOFF_ALERT[a.motivo] ?? HANDOFF_ALERT.otro;
  const ultimo = (a.ultimo ?? "").trim();
  return [
    `${h.title}${a.tienda ? ` · ${esc(a.tienda)}` : ""}`,
    "",
    `👤 <b>${esc(a.cliente.nombre || "Sin nombre")}</b>`,
    a.cliente.telefono ? `📲 ${esc(localPhone(a.cliente.telefono))}` : "",
    a.pedido
      ? `📦 ${esc(a.pedido.productos || "Pedido")} · ${a.pedido.total} · ${esc(a.pedido.etapa)}`
      : "",
    ultimo ? `💬 «${esc(ultimo.length > 300 ? `${ultimo.slice(0, 300)}…` : ultimo)}»` : "",
    a.reason.trim() ? `📝 IA: ${esc(a.reason.trim())}` : "",
    "",
    `<i>${h.hint}</i>`,
    "",
    [
      `<a href="${esc(`${panel(a.webUrl)}/inbox?c=${a.conversationId}`)}">Abrir conversación</a>`,
      a.pedido
        ? `<a href="${esc(`${panel(a.webUrl)}/pedidos?pedido=${a.pedido.id}`)}">Ver pedido</a>`
        : "",
    ]
      .filter(Boolean)
      .join(" · "),
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

const itemsText = (items: { quantity: number; name: string; variant?: string | null }[]) =>
  items.map((i) => `${i.quantity}× ${i.name}${i.variant ? ` (${i.variant})` : ""}`).join(", ");

/** La IA pasó una conversación a un humano: aviso según el motivo (si ese aviso está activo). */
export async function notifyHandoff(
  deps: TelegramDeps,
  e: { tenantId: string; conversationId: string; reason: string; motivo: HandoffMotivo },
) {
  const cfg = await loadTelegram(deps, e.tenantId);
  const kind = (HANDOFF_ALERT[e.motivo] ?? HANDOFF_ALERT.otro).kind;
  if (!cfg?.enabled || !cfg.alerts[kind] || !cfg.botToken || !cfg.chatIds.length) return false;
  const data = await withTenant(deps.db, e.tenantId, async (tx) => {
    const [c] = await tx
      .select({
        name: contacts.name,
        profileName: contacts.profileName,
        phone: contacts.phone,
      })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, e.conversationId));
    const [last] = await tx
      .select({ body: messages.body, type: messages.type })
      .from(messages)
      .where(and(eq(messages.conversationId, e.conversationId), eq(messages.direction, "in")))
      .orderBy(desc(messages.sentAt))
      .limit(1);
    const [o] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.conversationId, e.conversationId), ne(orders.stage, "cancelado")))
      .orderBy(desc(orders.createdAt))
      .limit(1);
    return { c, last, o };
  });
  const text = handoffMessage({
    motivo: e.motivo,
    reason: e.reason,
    tienda: await storeName(deps.db, e.tenantId),
    webUrl: deps.webUrl,
    conversationId: e.conversationId,
    cliente: {
      nombre:
        [data.o?.customer.nombre, data.o?.customer.apellido].filter(Boolean).join(" ") ||
        data.c?.name ||
        data.c?.profileName ||
        "",
      telefono: data.c?.phone ?? "",
    },
    ultimo:
      data.last?.body || (data.last ? `(${data.last.type === "audio" ? "audio" : "archivo"})` : ""),
    pedido: data.o
      ? {
          id: data.o.id,
          productos: itemsText(data.o.items),
          total: money(data.o.total),
          etapa: ORDER_STAGES[data.o.stage as keyof typeof ORDER_STAGES] ?? data.o.stage,
        }
      : null,
  });
  await sendToChats(cfg, text, deps.fetchImpl);
  return true;
}

type OrderRow = typeof orders.$inferSelect;

export function novedadMessage(
  o: OrderRow,
  ev: { rawStatus: string | null; message: string },
  ctx: { tienda: string; webUrl: string },
) {
  const c = o.customer;
  const nombre = [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
  const estado = (ev.rawStatus || ev.message || "Novedad").trim();
  return [
    `🚚 <b>NOVEDAD DE ENVÍO</b>${ctx.tienda ? ` · ${esc(ctx.tienda)}` : ""}`,
    "",
    `👤 <b>${esc(nombre)}</b>`,
    c.telefono ? `📲 ${esc(localPhone(c.telefono))}` : "",
    `🛍️ ${esc(itemsText(o.items) || "—")} · ${money(o.total)}`,
    `📍 ${esc([c.ciudad, c.provincia].filter(Boolean).join(", ") || "—")}`,
    `⚠️ ${esc(estado)}`,
    o.trackingCode
      ? `🧾 Guía ${esc(o.trackingCode)}${o.carrier ? ` · ${esc(o.carrier)}` : ""}`
      : "",
    "",
    "<i>Contacta al cliente y soluciónala en Dropi antes de que se devuelva.</i>",
    "",
    [
      `<a href="${esc(`${panel(ctx.webUrl)}/pedidos?pedido=${o.id}`)}">Ver pedido</a>`,
      o.conversationId
        ? `<a href="${esc(`${panel(ctx.webUrl)}/inbox?c=${o.conversationId}`)}">Abrir chat</a>`
        : "",
    ]
      .filter(Boolean)
      .join(" · "),
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

/** Avisa las novedades de envío nuevas de una tienda (una vez por evento de Dropi). */
export async function notifyTenantNovedades(
  deps: TelegramDeps,
  tenantId: string,
  now = new Date(),
) {
  const cfg = await loadTelegram(deps, tenantId).catch(() => null);
  if (!cfg?.enabled || !cfg.alerts.novedades || !cfg.botToken || !cfg.chatIds.length)
    return { sent: 0, failed: 0 };
  const since = new Date(
    Math.max(Date.parse(cfg.activatedAt ?? "") || 0, now.getTime() - NOVEDAD_MAX_AGE_MS),
  );
  const rows = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({
        eventId: orderEvents.id,
        rawStatus: orderEvents.rawStatus,
        message: orderEvents.message,
        order: orders,
      })
      .from(orderEvents)
      .innerJoin(orders, eq(orders.id, orderEvents.orderId))
      .where(
        and(
          eq(orderEvents.source, "dropi"),
          eq(orderEvents.stage, "novedad"),
          gte(orderEvents.createdAt, since),
          // Una vez por pedido y estado de Dropi: si Dropi repite la misma novedad, no se
          // vuelve a avisar; una novedad distinta del mismo pedido sí.
          sql`not exists (select 1 from ${orderEvents} t where t.order_id = ${orders.id}
                and t.source = 'telegram' and t.payload->>'tipo' = 'novedad'
                and t.payload->>'estado' = coalesce(${orderEvents.rawStatus}, '')
                and t.payload->>'enviado' = 'true')`,
          sql`(select count(*) from ${orderEvents} t where t.order_id = ${orders.id}
                and t.source = 'telegram' and t.payload->>'tipo' = 'novedad'
                and t.payload->>'estado' = coalesce(${orderEvents.rawStatus}, '')) < ${MAX_ATTEMPTS}`,
        ),
      )
      .orderBy(orderEvents.createdAt)
      .limit(30),
  );
  if (!rows.length) return { sent: 0, failed: 0 };
  const tienda = await storeName(deps.db, tenantId);
  let sent = 0;
  let failed = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${r.order.id}|${r.rawStatus ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let enviado = true;
    let message = "Aviso de novedad enviado por Telegram.";
    try {
      const res = await sendToChats(
        cfg,
        novedadMessage(r.order, r, { tienda, webUrl: deps.webUrl }),
        deps.fetchImpl,
      );
      if (res.errors.length) message += ` No llegó a: ${res.errors.join(" · ")}`;
      sent++;
    } catch (e) {
      enviado = false;
      failed++;
      message = `Falló el aviso de novedad por Telegram: ${(e as Error).message}`;
    }
    await withTenant(deps.db, tenantId, (tx) =>
      tx.insert(orderEvents).values({
        orderId: r.order.id,
        source: "telegram",
        stage: r.order.stage,
        message: message.slice(0, 500),
        payload: {
          aviso: "telegram",
          tipo: "novedad",
          ref: r.eventId,
          estado: r.rawStatus ?? "",
          enviado,
        },
      }),
    );
    if (!enviado && /token del bot no es válido/.test(message)) break;
  }
  return { sent, failed };
}

/** Quién canceló el pedido, según la fuente del evento. */
const CANCEL_BY: Record<string, string> = {
  humano: "🧑‍💼 Lo canceló un asesor desde el panel",
  dropi: "📦 Cancelado en Dropi",
  sistema: "⏰ Cancelado automáticamente",
  ia: "🤖 Cancelado por la IA",
};

export function cancelMessage(
  o: OrderRow,
  ev: { source: string; rawStatus: string | null; message: string },
  ctx: { tienda: string; webUrl: string },
) {
  const c = o.customer;
  const nombre = [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
  const detalle = (ev.source === "dropi" ? ev.rawStatus || ev.message : ev.message).trim();
  return [
    `❌ <b>PEDIDO CANCELADO</b>${ctx.tienda ? ` · ${esc(ctx.tienda)}` : ""}`,
    "",
    `👤 <b>${esc(nombre)}</b>`,
    c.telefono ? `📲 ${esc(localPhone(c.telefono))}` : "",
    `🛍️ ${esc(itemsText(o.items) || "—")} · ${money(o.total)}`,
    `📍 ${esc([c.ciudad, c.provincia].filter(Boolean).join(", ") || "—")}`,
    CANCEL_BY[ev.source] ?? "🚫 Cancelado",
    detalle ? `📝 ${esc(detalle.length > 300 ? `${detalle.slice(0, 300)}…` : detalle)}` : "",
    "",
    o.conversationId
      ? "<i>Escríbele al cliente si quieres recuperar la venta.</i>"
      : "<i>Este pedido no tiene chat en Selichat.</i>",
    "",
    [
      o.conversationId
        ? `<a href="${esc(`${panel(ctx.webUrl)}/inbox?c=${o.conversationId}`)}">Abrir conversación</a>`
        : "",
      `<a href="${esc(`${panel(ctx.webUrl)}/pedidos?pedido=${o.id}`)}">Ver pedido</a>`,
    ]
      .filter(Boolean)
      .join(" · "),
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

/** Avisa los pedidos que pasaron a cancelado (una vez por pedido, venga de donde venga). */
export async function notifyTenantCancelados(
  deps: TelegramDeps,
  tenantId: string,
  now = new Date(),
) {
  const cfg = await loadTelegram(deps, tenantId).catch(() => null);
  if (!cfg?.enabled || !cfg.alerts.cancelados || !cfg.botToken || !cfg.chatIds.length)
    return { sent: 0, failed: 0 };
  const since = new Date(
    Math.max(Date.parse(cfg.activatedAt ?? "") || 0, now.getTime() - NOVEDAD_MAX_AGE_MS),
  );
  const rows = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({
        eventId: orderEvents.id,
        source: orderEvents.source,
        rawStatus: orderEvents.rawStatus,
        message: orderEvents.message,
        order: orders,
      })
      .from(orderEvents)
      .innerJoin(orders, eq(orders.id, orderEvents.orderId))
      .where(
        and(
          eq(orderEvents.stage, "cancelado"),
          ne(orderEvents.source, "telegram"),
          // Sigue cancelado (si lo reactivaron antes del aviso, ya no se avisa).
          eq(orders.stage, "cancelado"),
          gte(orderEvents.createdAt, since),
          sql`not exists (select 1 from ${orderEvents} t where t.order_id = ${orders.id}
                and t.source = 'telegram' and t.payload->>'tipo' = 'cancelado'
                and t.payload->>'enviado' = 'true')`,
          sql`(select count(*) from ${orderEvents} t where t.order_id = ${orders.id}
                and t.source = 'telegram' and t.payload->>'tipo' = 'cancelado') < ${MAX_ATTEMPTS}`,
        ),
      )
      // El primer evento de cancelación de cada pedido es el que dice quién lo canceló.
      .orderBy(orderEvents.createdAt)
      .limit(50),
  );
  if (!rows.length) return { sent: 0, failed: 0 };
  const tienda = await storeName(deps.db, tenantId);
  let sent = 0;
  let failed = 0;
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.order.id)) continue;
    seen.add(r.order.id);
    let enviado = true;
    let message = "Aviso de pedido cancelado enviado por Telegram.";
    try {
      const res = await sendToChats(
        cfg,
        cancelMessage(r.order, r, { tienda, webUrl: deps.webUrl }),
        deps.fetchImpl,
      );
      if (res.errors.length) message += ` No llegó a: ${res.errors.join(" · ")}`;
      sent++;
    } catch (e) {
      enviado = false;
      failed++;
      message = `Falló el aviso de pedido cancelado por Telegram: ${(e as Error).message}`;
    }
    await withTenant(deps.db, tenantId, (tx) =>
      tx.insert(orderEvents).values({
        orderId: r.order.id,
        source: "telegram",
        stage: r.order.stage,
        message: message.slice(0, 500),
        payload: { aviso: "telegram", tipo: "cancelado", ref: r.eventId, enviado },
      }),
    );
    if (!enviado && /token del bot no es válido/.test(message)) break;
  }
  return { sent, failed };
}

export interface PickupAlert {
  tienda: string;
  webUrl: string;
  /** «retirado»: acaba de decir que retiró; «foto»: mandó el comprobante. */
  kind: "retirado" | "foto";
  /** Quién lo marcó: la IA desde el chat o un asesor desde el panel. */
  source: "ia" | "humano";
  /** Fecha del retiro para el mensaje a la agencia (dd/mm). */
  fecha: string;
  agencia: { nombre: string; whatsapp: string | null } | null;
}

export function pickupMessage(o: OrderRow, a: PickupAlert) {
  const c = o.customer;
  const nombre = [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
  const guia = o.trackingCode
    ? `N° ${o.trackingCode}`
    : o.dropiOrderId
      ? `del pedido Dropi #${o.dropiOrderId}`
      : "";
  const paraAgencia = `Buen día, el cliente ${nombre} retiró el paquete con guía ${guia} el ${a.fecha}. En el sistema aún aparece en oficina, ¿nos ayudan a actualizarlo? Gracias.`;
  const agenciaLink = a.agencia?.whatsapp
    ? `https://wa.me/${a.agencia.whatsapp}?text=${encodeURIComponent(paraAgencia)}`
    : "";
  const links = [
    o.conversationId
      ? `<a href="${esc(`${panel(a.webUrl)}/inbox?c=${o.conversationId}`)}">Abrir conversación</a>`
      : "",
    `<a href="${esc(`${panel(a.webUrl)}/pedidos?pedido=${o.id}`)}">Ver pedido</a>`,
    agenciaLink ? `<a href="${esc(agenciaLink)}">Escribir a la agencia</a>` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (a.kind === "foto")
    return [
      `📷 <b>COMPROBANTE DE RETIRO</b>${a.tienda ? ` · ${esc(a.tienda)}` : ""}`,
      "",
      `👤 <b>${esc(nombre)}</b> envió la foto de su retiro.`,
      o.trackingCode ? `🧾 Guía ${esc(o.trackingCode)}` : "",
      "",
      "<i>Está en la conversación: úsala para que Servientrega o Dropi lo actualicen.</i>",
      "",
      links,
    ]
      .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
      .join("\n")
      .trim();
  return [
    `📦 <b>YA RETIRÓ · FALTA QUE SERVIENTREGA LO ACTUALICE</b>${a.tienda ? ` · ${esc(a.tienda)}` : ""}`,
    "",
    `👤 <b>${esc(nombre)}</b>`,
    c.telefono ? `📲 ${esc(localPhone(c.telefono))}` : "",
    `🛍️ ${esc(itemsText(o.items) || "—")} · ${money(o.total)}${o.rateType === "CON RECAUDO" ? " · contra entrega" : ""}`,
    o.trackingCode
      ? `🧾 Guía ${esc(o.trackingCode)}${o.carrier ? ` · ${esc(o.carrier)}` : ""}`
      : "",
    a.agencia ? `🏢 ${esc(a.agencia.nombre)}` : "",
    a.source === "ia" ? "💬 Lo dijo el cliente en el chat" : "🧑‍💼 Lo marcó un asesor",
    "",
    o.rateType === "CON RECAUDO"
      ? "<i>Ya no le llegan recordatorios. Es contra entrega: si Servientrega no lo registra, Dropi no te paga ese cobro.</i>"
      : "<i>Ya no le llegan recordatorios. Pide que Servientrega lo registre antes de que lo devuelvan.</i>",
    a.agencia && !a.agencia.whatsapp
      ? "<i>Esta agencia no tiene WhatsApp registrado: llámala o escríbele por otro medio.</i>"
      : "",
    "",
    links,
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

/** Aviso inmediato de «ya retiró» (o de la foto del comprobante), si está activo. */
export async function notifyPickup(
  deps: TelegramDeps,
  e: { tenantId: string; orderId: string; kind: "retirado" | "foto"; source: "ia" | "humano" },
) {
  const cfg = await loadTelegram(deps, e.tenantId);
  if (!cfg?.enabled || !cfg.alerts.retiros || !cfg.botToken || !cfg.chatIds.length) return false;
  const [o] = await withTenant(deps.db, e.tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, e.orderId)),
  );
  if (!o) return false;
  const ag = agencyFromRegistro(o.customer.agencia);
  const timeZone = await tenantTimezone(deps.db, e.tenantId);
  const [, m, d] = localClock(
    timeZone,
    o.pickup?.at ? new Date(o.pickup.at) : new Date(),
  ).day.split("-");
  const text = pickupMessage(o, {
    tienda: await storeName(deps.db, e.tenantId),
    webUrl: deps.webUrl,
    kind: e.kind,
    source: e.source,
    fecha: `${d}/${m}`,
    agencia: ag
      ? { nombre: agencyName(ag), whatsapp: agencyWhatsapp(ag.telefono) }
      : o.customer.agencia
        ? { nombre: o.customer.agencia.split("---")[0] ?? "", whatsapp: null }
        : null,
  });
  await sendToChats(cfg, text, deps.fetchImpl);
  await withTenant(deps.db, e.tenantId, (tx) =>
    tx.insert(orderEvents).values({
      orderId: o.id,
      source: "telegram",
      stage: o.stage,
      message:
        e.kind === "foto"
          ? "Aviso del comprobante de retiro enviado por Telegram."
          : "Aviso de «ya retiró» enviado por Telegram.",
      payload: {
        aviso: "telegram",
        tipo: e.kind === "foto" ? "retiro_foto" : "retirado",
        enviado: true,
      },
    }),
  );
  return true;
}

/**
 * La llamada con IA detectó un problema que debe revisar una persona («no hice ese pedido»,
 * «ya no lo quiero», «la agencia estaba cerrada»…). Usa el mismo interruptor que «ya retiró».
 */
export async function notifyCallProblem(
  deps: TelegramDeps,
  e: { tenantId: string; orderId: string; problema: string; nota: string },
) {
  const cfg = await loadTelegram(deps, e.tenantId);
  if (!cfg?.enabled || !cfg.alerts.retiros || !cfg.botToken || !cfg.chatIds.length) return false;
  const [o] = await withTenant(deps.db, e.tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, e.orderId)),
  );
  if (!o) return false;
  const c = o.customer;
  const nombre = [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
  const tienda = await storeName(deps.db, e.tenantId);
  const links = [
    o.conversationId
      ? `<a href="${esc(`${panel(deps.webUrl)}/inbox?c=${o.conversationId}`)}">Abrir conversación</a>`
      : "",
    `<a href="${esc(`${panel(deps.webUrl)}/pedidos?pedido=${o.id}`)}">Ver pedido</a>`,
  ]
    .filter(Boolean)
    .join(" · ");
  const text = [
    `📞⚠️ <b>REVISAR: ${esc(e.problema.toUpperCase())}</b>${tienda ? ` · ${esc(tienda)}` : ""}`,
    "",
    `👤 <b>${esc(nombre)}</b>`,
    c.telefono ? `📲 ${esc(localPhone(c.telefono))}` : "",
    `🛍️ ${esc(itemsText(o.items) || "—")} · ${money(o.total)}`,
    o.trackingCode ? `🧾 Guía ${esc(o.trackingCode)}` : "",
    e.nota ? `📝 ${esc(e.nota)}` : "",
    "",
    "<i>Lo detectó la llamada con IA del retiro en agencia.</i>",
    "",
    links,
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
  await sendToChats(cfg, text, deps.fetchImpl);
  return true;
}

export interface DailySummary {
  ventas: number;
  total: number;
  porOrigen: { ia: number; web: number; humano: number };
  leadsNuevos: number;
  cancelados: number;
  porAtender: number;
  novedades: number;
}

export function dailySummaryMessage(
  s: DailySummary,
  ctx: { tienda: string; webUrl: string; day: string },
) {
  const [y, m, d] = ctx.day.split("-");
  const origen = [
    s.porOrigen.ia ? `🤖 IA ${s.porOrigen.ia}` : "",
    s.porOrigen.web ? `🌐 Web ${s.porOrigen.web}` : "",
    s.porOrigen.humano ? `🧑‍💼 Asesor ${s.porOrigen.humano}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const conversion = s.leadsNuevos ? Math.round((s.ventas / s.leadsNuevos) * 100) : null;
  return [
    `📊 <b>Resumen del día</b> ${d}/${m}/${y}${ctx.tienda ? ` · ${esc(ctx.tienda)}` : ""}`,
    "",
    `🛒 Ventas: <b>${s.ventas}</b> · ${money(s.total)}`,
    origen,
    `💬 Leads nuevos: <b>${s.leadsNuevos}</b>${conversion !== null ? ` · conversión ${conversion}%` : ""}`,
    s.cancelados ? `🚫 Pedidos cancelados hoy: <b>${s.cancelados}</b>` : "",
    "",
    "<b>Pendientes</b>",
    `🙋 Chats esperando a un asesor: <b>${s.porAtender}</b>`,
    `🚚 Pedidos con novedad: <b>${s.novedades}</b>`,
    "",
    `<a href="${esc(`${panel(ctx.webUrl)}/inbox`)}">Abrir la bandeja</a> · ` +
      `<a href="${esc(`${panel(ctx.webUrl)}/pedidos`)}">Ver pedidos</a>`,
  ]
    .filter((l, i, all) => l !== "" || (i > 0 && all[i - 1] !== ""))
    .join("\n")
    .trim();
}

/** Números del día local de la tienda. */
export async function dailySummary(db: Database, tenantId: string, day: string, timeZone: string) {
  const today = (col: AnyColumn) => sql`(${col} at time zone ${timeZone})::date = ${day}::date`;
  return withTenant(db, tenantId, async (tx) => {
    const sales = await tx
      .select({
        source: orders.source,
        n: sql<number>`count(*)::int`,
        total: sql<string>`coalesce(sum(${orders.total}), 0)`,
      })
      .from(orders)
      .where(and(today(orders.createdAt), ne(orders.stage, "cancelado")))
      .groupBy(orders.source);
    const [cancel] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(eq(orders.stage, "cancelado"), today(orders.updatedAt)));
    const [leads] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(conversations)
      .where(today(conversations.createdAt));
    const [waiting] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(conversations)
      .where(
        and(
          eq(conversations.botPaused, true),
          sql`'requiere_humano' = any(${conversations.labels})`,
          isNull(conversations.archivedAt),
        ),
      );
    const [nov] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(eq(orders.stage, "novedad"));
    const by = (s: string) => sales.find((r) => r.source === s)?.n ?? 0;
    return {
      ventas: sales.reduce((a, r) => a + r.n, 0),
      total: sales.reduce((a, r) => a + Number(r.total), 0),
      porOrigen: { ia: by("ia"), web: by("web"), humano: by("humano") },
      leadsNuevos: leads?.n ?? 0,
      cancelados: cancel?.n ?? 0,
      porAtender: waiting?.n ?? 0,
      novedades: nov?.n ?? 0,
    } satisfies DailySummary;
  });
}

/** Resumen diario: una vez por día, desde las 20:00 de la tienda (también en días sin ventas). */
export async function notifyDailySummary(deps: TelegramDeps, tenantId: string, now = new Date()) {
  const cfg = await loadTelegram(deps, tenantId);
  if (!cfg?.enabled || !cfg.alerts.resumen || !cfg.botToken || !cfg.chatIds.length) return false;
  const timeZone = await tenantTimezone(deps.db, tenantId);
  const { day, hour } = localClock(timeZone, now);
  if (hour < DAILY_SUMMARY_HOUR || cfg.summaryDay === day) return false;
  // Se marca antes de enviar: si Telegram falla, no se reintenta cada 20 s toda la noche.
  await patchTelegram(deps, tenantId, { summaryDay: day });
  const s = await dailySummary(deps.db, tenantId, day, timeZone);
  const tienda = await storeName(deps.db, tenantId);
  const text = dailySummaryMessage(s, { tienda, webUrl: deps.webUrl, day });
  await sendToChats(cfg, text, deps.fetchImpl);
  return true;
}

/** Pasada por las tiendas con Telegram activo: ventas, cancelados, novedades y resúmenes. */
export async function runTelegramSales(deps: TelegramDeps, now = new Date()) {
  const tenants = await deps.db.select({ id: telegramTenants.tenantId }).from(telegramTenants);
  let sent = 0;
  let failed = 0;
  for (const { id } of tenants) {
    const r = await notifyTenantSales(deps, id, now).catch(() => ({ sent: 0, failed: 1 }));
    const n = await notifyTenantNovedades(deps, id, now).catch(() => ({ sent: 0, failed: 1 }));
    const x = await notifyTenantCancelados(deps, id, now).catch(() => ({ sent: 0, failed: 1 }));
    await notifyAgencySummary(deps, id, now).catch(() => false);
    await notifyDailySummary(deps, id, now).catch(() => false);
    sent += r.sent + n.sent + x.sent;
    failed += r.failed + n.failed + x.failed;
  }
  return { sent, failed };
}
