/**
 * Agente logístico: avisos por WhatsApp al cliente según el estado del pedido en Dropi
 * (guía generada, en camino, llegó a la agencia, recordatorio de retiro, entregado, novedad).
 *
 * - Texto editable por aviso con variables ({nombre}, {guia}, {agencia}…). Dentro de las 24 h
 *   del último mensaje del cliente se envía ese texto; después, solo la plantilla aprobada (si no
 *   hay, queda anotado en el historial del pedido).
 * - Respeta el horario de envío de la tienda: fuera de horario no se envía al momento y la tarea
 *   periódica lo manda cuando abre el horario (solo cambios de las últimas 72 h).
 * - Cada aviso sale una sola vez por pedido (order_events.payload.aviso). El recordatorio de
 *   retiro es la excepción: sale una vez por día (payload.dia), en la primera pasada dentro del
 *   horario de envío (por la mañana, al abrir), desde el día siguiente a la llegada a la agencia
 *   y hasta que el cliente lo retire o el pedido cambie de etapa.
 * - Un pedido creado fuera del chat («Nuevo pedido», tienda web) también avisa: se usa la
 *   conversación de ese teléfono (y se liga si no tiene otro pedido vivo). Si el cliente nunca
 *   escribió y el aviso tiene plantilla, se abre una conversación en el número de WhatsApp.
 */
import { schema, withTenant } from "@chatea/db";
import {
  agencyLabel,
  NOTICE_INFO,
  NOTICE_TEMPLATE_PARAMS,
  type NoticeKind,
  type OrderNotices,
  type OrderStage,
  PICKUP_STOPS_REMINDER,
  type PickupStatus,
  pickupForStay,
  renderNotice,
} from "@chatea/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { inSendingHours } from "../agent/followups.js";
import { directorio } from "../carriers/agencias-geo.js";
import {
  agencyBlockFromRegistro,
  agencyFromRegistro,
  agencyName,
  mapUrl,
} from "../carriers/agency-info.js";
import type { RealtimeBus } from "../realtime.js";
import {
  qrConversation,
  type SendInput,
  sendToConversation,
  type WaConfig,
} from "../whatsapp/service.js";
import { conversationForNotice } from "./link.js";
import { type DropiDeps, loadDropi } from "./service.js";

const {
  orders,
  orderEvents,
  conversations,
  contacts,
  dropiRoutes,
  tenantSettings,
  messageTemplates,
  organization,
} = schema;
const WINDOW_MS = 24 * 3600_000;
/** Solo se avisa de cambios recientes: al activar un aviso no se escribe a pedidos viejos. */
const RECENT_MS = 72 * 3600_000;

export interface NotifyDeps extends DropiDeps {
  wa: WaConfig;
  bus: RealtimeBus;
  /** false en pruebas: no depender de la hora a la que corren. */
  respectHours?: boolean;
}

type OrderRow = typeof orders.$inferSelect;

/** Etapa del pedido → aviso que le corresponde. */
const STAGE_NOTICE: Partial<Record<OrderStage, NoticeKind>> = {
  guia_generada: "guia",
  en_transito: "transito",
  en_oficina: "retiro",
  entregado: "entregado",
  novedad: "novedad",
};

const firstName = (n: string) => n.trim().split(/\s+/)[0] ?? "";

/** «SERVIENTREGA» → «Servientrega» (Dropi guarda las transportadoras en mayúsculas). */
const prettyCarrier = (c: string) =>
  c && c === c.toUpperCase()
    ? c.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase())
    : c;

/** Agencia registrada (NOMBRE---SECTOR---DIRECCIÓN) con su horario del directorio. */
function agencyInfo(registro: string | undefined) {
  if (!registro) return null;
  const [nombreRaw = "", , direccion = ""] = registro.split("---");
  const nombre = nombreRaw.trim().toUpperCase();
  const a = directorio().find((x) => x.nombre.toUpperCase() === nombre);
  const sabados =
    a?.finDeSemana && !/^(no|-|cerrado)/i.test(a.finDeSemana) ? ` · sábados ${a.finDeSemana}` : "";
  return {
    nombre: a ? `la agencia *${agencyName(a)}*` : agencyLabel(registro),
    ciudad: a?.ciudad ?? "",
    direccion: a?.direccion ?? direccion,
    horario: a?.horario ? `Lunes a viernes ${a.horario}${sabados}` : "",
  };
}

/** Ficha de la agencia sin el nombre ni el mapa, en una línea: «(dirección · horario · teléfono)». */
function agencyLine(ficha: string) {
  const parts = ficha
    .split("\n")
    .slice(1)
    .filter((l) => !/https?:\/\//.test(l))
    .map((l) => l.replace(/^[^\p{L}\p{N}]+/u, "").trim())
    .filter(Boolean);
  return parts.length ? `(${parts.join(" · ")})` : "";
}

/**
 * Agencia donde el cliente retira: la que eligió o, si el rastreo de Servientrega muestra que el
 * paquete ya está en otra agencia del directorio (desvío por novedad), esa.
 */
function pickupAgency(o: OrderRow): string | undefined {
  const there = o.courier?.agency?.name;
  if (o.stage === "en_oficina" && there && agencyFromRegistro(there)) {
    const chosen = o.customer.agencia?.split("---")[0]?.trim().toUpperCase();
    if (chosen !== there.trim().toUpperCase()) return there;
  }
  return o.customer.agencia;
}

/** Valores de las variables del aviso para este pedido. */
export function noticeVars(
  o: OrderRow,
  ctx: { nombre: string; tienda: string; trackingUrl: string },
): Record<string, string> {
  const c = o.customer;
  const registro = pickupAgency(o);
  const ag = agencyInfo(registro);
  const carrier = prettyCarrier(o.carrier || (c.agencia ? "Servientrega" : ""));
  const guia = o.trackingCode ?? "";
  const ciudad = (ag?.ciudad || c.ciudad || "").toString();
  // La referencia puede traer el enlace del GPS para el mensajero: al cliente no se le repite.
  const referencia = (c.referencia ?? "").replace(/\s*·?\s*Ubicación GPS: \S+/g, "").trim();
  // Dirección elegida: la agencia de retiro o el domicilio con su referencia.
  const direccion = ag
    ? [`retiro en ${ag.nombre}`, ag.direccion, ciudad].filter(Boolean).join(", ")
    : [c.direccion, referencia, ciudad].filter(Boolean).join(", ");
  // Ficha de la agencia (nombre, dirección, horarios, teléfono y mapa).
  const agenciaInfo = agencyBlockFromRegistro(registro);
  const geo = agencyFromRegistro(registro);
  const entrega = agenciaInfo
    ? `Lo retiras en 👇\n${agenciaInfo}`
    : direccion
      ? `🏠 Te lo entregamos en: ${direccion}`
      : "";
  return {
    nombre: ctx.nombre,
    producto:
      o.items
        .map((i) => i.name)
        .filter(Boolean)
        .join(" + ") || "tu producto",
    guia,
    seguimiento:
      ctx.trackingUrl && guia ? ctx.trackingUrl.replaceAll("{guia}", encodeURIComponent(guia)) : "",
    transportadora: carrier,
    direccion,
    entrega,
    agencia_info: agenciaInfo,
    // En una sola línea (las plantillas de Meta no aceptan saltos de línea en una variable):
    // nombre de la agencia con su dirección, horarios y teléfono.
    agencia: ag
      ? [ag.nombre, agencyLine(agenciaInfo)].filter(Boolean).join(" ")
      : carrier
        ? `la oficina de ${carrier}`
        : "la oficina de la transportadora",
    direccion_agencia: ag?.direccion ?? "",
    mapa: geo ? mapUrl(geo) : "",
    horario: ag?.horario ?? "",
    total: o.rateType === "CON RECAUDO" ? `$${Number(o.total).toFixed(2)}` : "",
    ciudad,
    estado: (o.dropiStatus ?? "").toLowerCase(),
    // Motivo de la novedad según el rastreo de Servientrega; sin él, el estado de Dropi.
    motivo: (o.courier?.novedad?.text ?? o.dropiStatus ?? "").toLowerCase(),
    tienda: ctx.tienda,
  };
}

/** Cuántas variables ({{n}}) pide el cuerpo de la plantilla. */
/** Cuerpo de la plantilla con sus variables ({{1}}, {{2}}…) reemplazadas. */
export function templateText(components: Record<string, unknown>[], params: string[]) {
  const body = components.find((c) => String(c.type).toUpperCase() === "BODY");
  const text = typeof body?.text === "string" ? body.text : "";
  return text.replace(/\{\{(\d+)\}\}/g, (w, n) => params[Number(n) - 1] ?? w).trim();
}

function templateVarCount(components: Record<string, unknown>[]) {
  const body = components.find((c) => String(c.type).toUpperCase() === "BODY");
  const text = typeof body?.text === "string" ? body.text : "";
  return Math.max(0, ...[...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));
}

type TenantCtx = { notices: OrderNotices; tienda: string; inHours: boolean; timezone: string };

/** Día local (AAAA-MM-DD) en la zona horaria de la tienda. */
export const localDay = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);

/**
 * ¿Toca el recordatorio de retiro hoy? Desde el día siguiente a la llegada a la agencia, una vez
 * por día, y nunca el mismo día en que salió el aviso de llegada (para no enviar dos seguidos).
 */
export function pickupReminderDue(p: {
  today: string;
  arrivedDay: string;
  arrivalNoticeDay: string | null;
}) {
  return p.arrivedDay < p.today && (!p.arrivalNoticeDay || p.arrivalNoticeDay < p.today);
}

async function tenantCtx(
  deps: NotifyDeps,
  tenantId: string,
  now: Date,
  /** Lo pide un asesor: sirve aunque todos los avisos estén apagados. */
  asked = false,
): Promise<TenantCtx | null> {
  const dropi = await loadDropi(deps, tenantId).catch(() => null);
  const notices = dropi?.config.options.notices;
  if (!notices || (!asked && !Object.values(notices.events).some((e) => e.enabled))) return null;
  const [s] = await withTenant(deps.db, tenantId, (tx) => tx.select().from(tenantSettings));
  const [org] = await deps.db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, tenantId));
  const inHours =
    deps.respectHours === false ||
    inSendingHours(
      s?.messagingWindow ?? { start: "08:00", end: "22:00" },
      s?.timezone ?? "America/Guayaquil",
      now,
    );
  const timezone = s?.timezone ?? "America/Guayaquil";
  return { notices, tienda: s?.brandName?.trim() || org?.name || "", inHours, timezone };
}

/** Envía un aviso si está activo y no se envió antes. Devuelve si se envió. */
async function send(
  deps: NotifyDeps,
  tenantId: string,
  o: OrderRow,
  kind: NoticeKind,
  ctx: TenantCtx,
  /** Recordatorio diario: una vez por este día local (si no, una vez por pedido). */
  day?: string,
  /** Lo pidió un asesor en este caso: sale aunque el aviso esté apagado en la configuración. */
  asked = false,
): Promise<boolean> {
  const ev = ctx.notices.events[kind];
  if (!ev.enabled && !asked) return false;
  // Sin número de guía todavía: se espera (la tarea periódica lo reintenta cuando llegue).
  if (kind === "guia" && !o.trackingCode) return false;
  // A domicilio la transportadora sale de la cotización o la asigna Dropi: el aviso de pedido
  // creado la lleva siempre, así que espera a conocerla (la consulta periódica la completa).
  if (kind === "creado" && !o.carrier && !o.customer.agencia) return false;
  const info = NOTICE_INFO[kind];
  const pre = await withTenant(deps.db, tenantId, async (tx) => {
    const [done] = await tx
      .select({ id: orderEvents.id })
      .from(orderEvents)
      .where(
        and(
          eq(orderEvents.orderId, o.id),
          sql`${orderEvents.payload}->>'aviso' = ${kind}`,
          day ? sql`${orderEvents.payload}->>'dia' = ${day}` : undefined,
        ),
      )
      .limit(1);
    if (done) return null;
    // Pedido creado fuera del chat: se busca la conversación de ese teléfono (o se abre una si
    // hay plantilla, la única forma de escribir a quien nunca escribió).
    const [fresh] = await tx
      .select({ conversationId: orders.conversationId })
      .from(orders)
      .where(eq(orders.id, o.id));
    const convId =
      fresh?.conversationId ?? (await conversationForNotice(tx, o, Boolean(ev.template)));
    if (!convId) {
      await tx.insert(orderEvents).values({
        orderId: o.id,
        source: "sistema",
        stage: o.stage,
        message: `No se envió el aviso «${info.label}»: el teléfono del pedido no tiene conversación de WhatsApp y no hay plantilla configurada.`,
        payload: { aviso: kind, enviado: false, ...(day ? { dia: day } : {}) },
      });
      return null;
    }
    const [c] = await tx
      .select({
        lastInboundAt: conversations.lastInboundAt,
        qr: qrConversation,
        channelId: conversations.channelId,
        name: contacts.name,
        profileName: contacts.profileName,
      })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, convId));
    if (!c) return null;
    const [tpl] = ev.template
      ? await tx
          .select({ language: messageTemplates.language, components: messageTemplates.components })
          .from(messageTemplates)
          .where(
            and(
              eq(messageTemplates.channelId, c.channelId),
              eq(messageTemplates.name, ev.template),
              eq(messageTemplates.status, "APPROVED"),
            ),
          )
          .limit(1)
      : [];
    return { c, tpl, convId };
  });
  if (!pre) return false;
  const { convId } = pre;

  const vars = noticeVars(o, {
    nombre: firstName(o.customer.nombre || pre.c.name || pre.c.profileName || ""),
    tienda: ctx.tienda,
    trackingUrl: ctx.notices.trackingUrl,
  });
  const windowOpen =
    pre.c.qr || (pre.c.lastInboundAt && Date.now() - pre.c.lastInboundAt.getTime() < WINDOW_MS);
  let input: SendInput | null = null;
  if (windowOpen) {
    const body = renderNotice(ev.text.trim() || info.defaultText, vars);
    // Guía con archivo de Dropi: se envía el PDF/imagen con el texto como leyenda.
    if (body && kind === "guia" && o.guideUrl) {
      const isPdf = !/\.(png|jpe?g|webp)(\?|$)/i.test(o.guideUrl);
      input = isPdf
        ? {
            kind: "media",
            mediaType: "document",
            url: o.guideUrl,
            caption: body,
            filename: `guia-${vars.guia || "pedido"}.pdf`,
          }
        : { kind: "media", mediaType: "image", url: o.guideUrl, caption: body };
    } else if (body) input = { kind: "text", body };
  } else if (ev.template) {
    // Plantilla sincronizada: tantas variables como pida; si no está, las 4 primeras.
    const n = pre.tpl ? templateVarCount(pre.tpl.components) : 4;
    const params = NOTICE_TEMPLATE_PARAMS.slice(0, n).map((k) => vars[k] || "-");
    // En el chat se guarda el texto real de la plantilla con los datos puestos.
    const text = pre.tpl ? templateText(pre.tpl.components, params) : "";
    input = {
      kind: "template",
      name: ev.template,
      language: pre.tpl?.language || ctx.notices.idioma || "es",
      params,
      preview: text || `[plantilla ${ev.template}] ${info.label} · ${vars.producto}`,
    };
  }

  if (!input) {
    await withTenant(deps.db, tenantId, (tx) =>
      tx.insert(orderEvents).values({
        orderId: o.id,
        source: "sistema",
        stage: o.stage,
        message: `No se envió el aviso «${info.label}»: pasaron más de 24 h desde el último mensaje del cliente y no hay plantilla configurada.`,
        payload: { aviso: kind, enviado: false, ...(day ? { dia: day } : {}) },
      }),
    );
    return false;
  }
  let toSend = input;
  const deliver = async (i: SendInput) => {
    const m = await withTenant(deps.db, tenantId, (tx) =>
      sendToConversation(tx, deps.wa, convId, i, { kind: "sistema" }),
    );
    if (m) deps.bus.publish(tenantId, { type: "message", conversationId: convId, messageId: m.id });
    return Boolean(m) && m?.status !== "fallido";
  };
  let ok = await deliver(toSend);
  // El archivo de la guía no se pudo enviar (enlace vencido, etc.): al menos el texto.
  if (!ok && toSend.kind === "media" && toSend.caption) {
    toSend = { kind: "text", body: toSend.caption };
    ok = await deliver(toSend);
  }
  await withTenant(deps.db, tenantId, (tx) =>
    tx.insert(orderEvents).values({
      orderId: o.id,
      source: "sistema",
      stage: o.stage,
      message: ok
        ? `Aviso «${info.label}» enviado por WhatsApp${toSend.kind === "template" ? " (plantilla)" : ""}.`
        : `Falló el aviso «${info.label}» por WhatsApp.`,
      payload: { aviso: kind, enviado: ok, ...(day ? { dia: day } : {}) },
    }),
  );
  return ok;
}

/** Desde cuándo está el pedido en su etapa actual (último evento de Dropi con esa etapa). */
async function stageSince(deps: NotifyDeps, tenantId: string, o: OrderRow) {
  const [e] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ at: orderEvents.createdAt })
      .from(orderEvents)
      .where(
        and(
          eq(orderEvents.orderId, o.id),
          eq(orderEvents.stage, o.stage),
          eq(orderEvents.source, "dropi"),
        ),
      )
      .orderBy(desc(orderEvents.createdAt))
      .limit(1),
  );
  return e?.at ?? o.updatedAt;
}

/** Cambio de etapa (webhook o consulta): avisa al momento si está dentro del horario. */
export async function notifyStage(
  deps: NotifyDeps,
  tenantId: string,
  orderId: string,
  stage: OrderStage,
) {
  const kind = STAGE_NOTICE[stage];
  if (!kind) return false;
  const ctx = await tenantCtx(deps, tenantId, new Date());
  if (!ctx?.inHours) return false; // fuera de horario: lo envía la tarea periódica
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  return o ? send(deps, tenantId, o, kind, ctx) : false;
}

/** Etapas en las que aún tiene sentido avisar que el pedido se creó. */
const CREATED_STAGES: OrderStage[] = ["por_confirmar", "confirmado"];

/** Pedido recién subido a Dropi: confirma al cliente producto, dirección, transportadora y plazo. */
export async function notifyCreated(deps: NotifyDeps, tenantId: string, orderId: string) {
  const ctx = await tenantCtx(deps, tenantId, new Date());
  if (!ctx?.inHours) return false; // fuera de horario: lo envía la tarea periódica
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (!o?.dropiOrderId || !CREATED_STAGES.includes(o.stage as OrderStage)) return false;
  return send(deps, tenantId, o, "creado", ctx);
}

/**
 * Recordatorio de retiro pedido a mano desde la vista «En agencia»: se envía ahora (aunque
 * ya haya salido el de hoy) si el aviso está activo. Devuelve si se envió.
 */
export async function remindPickupNow(deps: NotifyDeps, tenantId: string, orderId: string) {
  const ctx = await tenantCtx(deps, tenantId, new Date());
  if (!ctx) return false;
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (o?.stage !== "en_oficina") return false;
  return send(deps, tenantId, o, "recordatorio", ctx, `manual-${Date.now()}`);
}

/**
 * Pedido que tomó un paquete parado en la agencia: el cliente nuevo recibe ya el aviso «Llegó a
 * la agencia» (ficha de la agencia, número de guía y valor a pagar), aunque sea fuera del
 * horario de envío porque lo pide un asesor. Desde ahí siguen los recordatorios de siempre.
 */
export async function notifyReassigned(deps: NotifyDeps, tenantId: string, orderId: string) {
  const ctx = await tenantCtx(deps, tenantId, new Date());
  if (!ctx) return false;
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (o?.stage !== "en_oficina") return false;
  return send(deps, tenantId, o, "retiro", ctx);
}

/**
 * Al cliente que no retiró y cuyo paquete pasó a otro pedido: su pedido se canceló y el
 * paquete ya no está en la agencia (para que no vaya a retirarlo con la guía vieja). Sale
 * cuando el asesor deja marcada la casilla «Avisar», aunque el aviso esté apagado.
 */
export async function notifyPackageTaken(deps: NotifyDeps, tenantId: string, orderId: string) {
  const ctx = await tenantCtx(deps, tenantId, new Date(), true);
  if (!ctx) return false;
  const [o] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.id, orderId)),
  );
  if (o?.stage !== "cancelado") return false;
  return send(deps, tenantId, o, "reasignado", ctx, undefined, true);
}

/** ¿El aviso «Paquete reasignado» viene marcado al reasignar? (configuración de avisos) */
export async function packageTakenByDefault(deps: NotifyDeps, tenantId: string) {
  const dropi = await loadDropi(deps, tenantId).catch(() => null);
  return dropi?.config.options.notices.events.reasignado.enabled ?? false;
}

/**
 * El cliente ya retiró (falta que Servientrega lo registre) o ya no lo quiere: no se le
 * recuerda más. Solo cuenta la gestión anotada en esta estadía en la agencia.
 */
export async function pickupStopsReminder(
  deps: Pick<NotifyDeps, "db">,
  tenantId: string,
  o: OrderRow,
) {
  if (!o.pickup || !PICKUP_STOPS_REMINDER.includes(o.pickup.status as PickupStatus)) return false;
  const [first] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ at: sql<Date | null>`min(${orderEvents.createdAt})` })
      .from(orderEvents)
      .where(
        and(
          eq(orderEvents.orderId, o.id),
          eq(orderEvents.stage, "en_oficina"),
          eq(orderEvents.source, "dropi"),
        ),
      ),
  );
  return pickupForStay(o.pickup, first?.at ?? null) !== null;
}

/** Cuándo salió (o se intentó) por última vez un aviso del pedido. */
async function lastNoticeAt(deps: NotifyDeps, tenantId: string, orderId: string, kind: NoticeKind) {
  const [e] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ at: orderEvents.createdAt })
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, orderId), sql`${orderEvents.payload}->>'aviso' = ${kind}`))
      .orderBy(desc(orderEvents.createdAt))
      .limit(1),
  );
  return e?.at ?? null;
}

/**
 * Tarea periódica: avisos pendientes (los que cayeron fuera de horario) y el recordatorio
 * diario de retiro mientras el pedido siga en la agencia.
 */
export async function runOrderNotices(deps: NotifyDeps, now = new Date()) {
  const tenants = await deps.db.select({ tenantId: dropiRoutes.tenantId }).from(dropiRoutes);
  let sent = 0;
  for (const { tenantId } of tenants) {
    const ctx = await tenantCtx(deps, tenantId, now);
    if (!ctx?.inHours) continue;
    const stages = [...(Object.keys(STAGE_NOTICE) as OrderStage[]), ...CREATED_STAGES];
    const list = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select()
        .from(orders)
        .where(inArray(orders.stage, stages))
        .orderBy(desc(orders.updatedAt))
        .limit(300),
    );
    for (const o of list) {
      // «Pedido creado» pendiente (subido fuera de horario o cuando falló el envío al momento).
      if (CREATED_STAGES.includes(o.stage as OrderStage)) {
        const age = o.uploadedAt ? now.getTime() - o.uploadedAt.getTime() : Infinity;
        if (o.dropiOrderId && age <= RECENT_MS && (await send(deps, tenantId, o, "creado", ctx)))
          sent++;
        continue;
      }
      const kind = STAGE_NOTICE[o.stage as OrderStage];
      if (!kind) continue;
      const since = await stageSince(deps, tenantId, o);
      const age = now.getTime() - since.getTime();
      if (age <= RECENT_MS && (await send(deps, tenantId, o, kind, ctx))) sent++;
      if (
        kind === "retiro" &&
        ctx.notices.events.recordatorio.enabled &&
        !(await pickupStopsReminder(deps, tenantId, o))
      ) {
        const today = localDay(now, ctx.timezone);
        const arrival = await lastNoticeAt(deps, tenantId, o.id, "retiro");
        const due = pickupReminderDue({
          today,
          arrivedDay: localDay(since, ctx.timezone),
          arrivalNoticeDay: arrival ? localDay(arrival, ctx.timezone) : null,
        });
        if (due && (await send(deps, tenantId, o, "recordatorio", ctx, today))) sent++;
      }
    }
  }
  return { sent };
}
