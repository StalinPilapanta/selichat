/**
 * Ventas reportadas a Meta (Conversions API para WhatsApp), tienda por tienda.
 *
 * Cada pasada recorre las tiendas con la función activa y envía un «Purchase» por cada pedido
 * que llegó a la etapa elegida (confirmado o entregado), creado después de activarla y que vino
 * de un número con píxel de WhatsApp. El historial del pedido guarda el resultado (fuente
 * «meta»): un pedido reportado no se vuelve a enviar y Meta además descarta repetidos por
 * `event_id`. Si una tienda falla (token sin permiso, Meta caído) las demás siguen.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { PURCHASE_STAGES, purchaseEvent, readMetaConversions } from "@chatea/shared";
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { GraphError } from "../whatsapp/graph.js";
import { graphFor, type WaConfig } from "../whatsapp/service.js";

const { orders, orderEvents, contacts, conversations, channels, tenantSettings } = schema;

export interface MetaDeps {
  db: Database;
  wa: WaConfig;
}

/** Intentos fallidos por pedido antes de dejarlo (queda el error visible en el pedido). */
export const MAX_ATTEMPTS = 3;
/**
 * Versión del registro de errores. Los errores anteriores (sin el detalle de Meta) no cuentan:
 * cada pedido se intenta de nuevo una vez para guardar por qué lo rechaza Meta.
 */
const ERROR_LOG_V = "2";
/**
 * «Parámetro inválido»: el mismo pedido fallaría igual, no se reintenta… hasta que la tienda
 * cambie la página (el error más común: page_id que no corresponde a su WhatsApp).
 */
const INVALID_PARAM = 100;
/** Meta rechaza eventos de más de 7 días: los pedidos viejos no se intentan. */
const MAX_AGE_MS = 7 * 24 * 3600_000;

const noPermission = (e: GraphError) =>
  e.code === 10 || e.code === 200 || /permission/i.test(e.message);

/** Por qué Meta rechazó, en palabras de la tienda. */
export function metaErrorText(e: unknown) {
  if (e instanceof GraphError) {
    if (e.tokenInvalid) return "El token de WhatsApp venció o no es válido. Vuelve a conectarlo.";
    if (noPermission(e))
      return "El token no tiene el permiso whatsapp_business_manage_events. Genéralo de nuevo con ese permiso.";
    const d = e.detail;
    const why = [d.userTitle, d.userMessage].filter(Boolean).join(": ");
    const ids = [d.subcode && `subcódigo ${d.subcode}`, d.fbtraceId && `fbtrace ${d.fbtraceId}`]
      .filter(Boolean)
      .join(", ");
    return `Meta respondió: ${e.message}${why ? ` — ${why}` : ""}${ids ? ` (${ids})` : ""}`;
  }
  return e instanceof Error ? e.message : "Error desconocido";
}

export async function runMetaConversions(deps: MetaDeps, now = new Date()) {
  const tenants = await deps.db.select({ id: schema.organization.id }).from(schema.organization);
  let sent = 0;
  let failed = 0;
  for (const { id: tenantId } of tenants) {
    const r = await reportTenant(deps, tenantId, now).catch(() => ({ sent: 0, failed: 1 }));
    sent += r.sent;
    failed += r.failed;
  }
  return { sent, failed };
}

export async function reportTenant(deps: MetaDeps, tenantId: string, now = new Date()) {
  const [settings] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select({ meta: tenantSettings.metaConversions }).from(tenantSettings).limit(1),
  );
  const cfg = readMetaConversions(settings?.meta);
  if (!cfg.enabled || !cfg.activatedAt) return { sent: 0, failed: 0 };
  if (cfg.mode === "prueba" && !cfg.testCode) return { sent: 0, failed: 0 };

  const since = new Date(Math.max(Date.parse(cfg.activatedAt), now.getTime() - MAX_AGE_MS));
  const rows = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ order: orders, contact: contacts, channel: channels })
      .from(orders)
      .innerJoin(conversations, eq(conversations.id, orders.conversationId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .leftJoin(contacts, eq(contacts.id, orders.contactId))
      .where(
        and(
          inArray(orders.stage, PURCHASE_STAGES[cfg.trigger]),
          gte(orders.createdAt, since),
          isNotNull(channels.metaDatasetId),
          // Ya reportado en este modo, o con demasiados intentos fallidos: no se toca. Lo enviado
          // en modo prueba no cuenta: al pasar a real se reporta de verdad.
          sql`not exists (select 1 from ${orderEvents} e where e.order_id = ${orders.id}
                and e.source = 'meta' and e.stage = 'enviado'
                and e.payload->>'mode' = ${cfg.mode})`,
          sql`(select count(*) from ${orderEvents} e where e.order_id = ${orders.id}
                and e.source = 'meta' and e.stage = 'error'
                and e.payload->>'mode' = ${cfg.mode}
                and e.payload->>'v' = ${ERROR_LOG_V}) < ${MAX_ATTEMPTS}`,
          sql`not exists (select 1 from ${orderEvents} e where e.order_id = ${orders.id}
                and e.source = 'meta' and e.stage = 'error'
                and e.payload->>'mode' = ${cfg.mode}
                and e.payload->>'v' = ${ERROR_LOG_V}
                and e.payload->>'code' = ${String(INVALID_PARAM)}
                and coalesce(e.payload->>'pageId', '') = ${cfg.pageId ?? ""})`,
        ),
      )
      .orderBy(desc(orders.updatedAt))
      .limit(100),
  );

  let sent = 0;
  let failed = 0;
  for (const { order, contact, channel } of rows) {
    const event = purchaseEvent({
      orderId: order.id,
      total: Number(order.total),
      currency: order.currency,
      wabaId: channel.wabaId,
      ctwaClid: contact?.ctwaClid ?? null,
      phone: contact?.phone ?? null,
      pageId: cfg.pageId,
      eventTime: Math.floor(now.getTime() / 1000),
    });
    // Sin anuncio rastreado ni página para el respaldo: no se puede atribuir, no se envía.
    if (!event) continue;
    const body: Record<string, unknown> = { data: [event], partner_agent: "selichat" };
    if (cfg.mode === "prueba") body.test_event_code = cfg.testCode;
    try {
      await graphFor(channel, deps.wa).sendEvents(channel.metaDatasetId as string, body);
      sent++;
      await log(deps, tenantId, order.id, "enviado", {
        mode: cfg.mode,
        via: contact?.ctwaClid ? "anuncio" : "telefono",
        value: event.custom_data.value,
      });
    } catch (e) {
      failed++;
      const g = e instanceof GraphError ? e : null;
      await log(
        deps,
        tenantId,
        order.id,
        "error",
        {
          mode: cfg.mode,
          v: ERROR_LOG_V,
          via: contact?.ctwaClid ? "anuncio" : "telefono",
          // Con otra página se vuelve a intentar (ver INVALID_PARAM).
          pageId: cfg.pageId ?? "",
          code: g?.code != null ? String(g.code) : null,
          subcode: g?.detail.subcode ?? null,
          fbtraceId: g?.detail.fbtraceId ?? null,
        },
        metaErrorText(e),
      );
      // Token inválido o sin permiso: fallaría igual con todos los pedidos de la tienda.
      if (e instanceof GraphError && (e.tokenInvalid || noPermission(e))) break;
    }
  }
  return { sent, failed };
}

function log(
  deps: MetaDeps,
  tenantId: string,
  orderId: string,
  stage: "enviado" | "error",
  payload: Record<string, unknown>,
  error?: string,
) {
  const message =
    stage === "enviado"
      ? payload.mode === "prueba"
        ? "Venta reportada a Meta (modo prueba: no cuenta para campañas)"
        : "Venta reportada a Meta"
      : `No se pudo reportar la venta a Meta: ${error}`;
  return withTenant(deps.db, tenantId, (tx) =>
    tx.insert(orderEvents).values({ orderId, source: "meta", stage, message, payload }),
  );
}
