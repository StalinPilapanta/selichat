/**
 * Agente IA de ventas (Fase 3a).
 *
 * Por cada turno del cliente (ya agrupado por el scheduler):
 *   1. Guardas: bot pausado, conversación cerrada, ventana de 24 h, último mensaje no es del cliente,
 *      límite de turnos por hora.
 *   2. Embudo inicial fijo (sin IA) la primera vez que se activa un producto, salvo que ya
 *      estuvieran conversando.
 *   3. Prompt por capas (plataforma > tienda > maestro > producto) + contexto dinámico
 *      (estado del pedido, hora local) → LLM con herramientas.
 *   4. La respuesta se parte en burbujas y se envía; cada ejecución queda en agent_runs.
 *
 * El LLM corre FUERA de transacciones: cada lectura/escritura usa su propio withTenant corto.
 */
import { type Database, schema, type Tx, withTenant } from "@chatea/db";
import { type CheckoutState, storeBlock } from "@chatea/shared";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import {
  AiNotConfiguredError,
  type ModelResolver,
  type TranscriberResolver,
  VISION_KINDS,
} from "../ai/models.js";
import type { Geocoder } from "../carriers/agencias-geo.js";
import {
  agencySettings,
  findAgencies,
  findAgenciesNear,
  resolveAgency,
} from "../carriers/servientrega.js";
import { markPickedUp } from "../orders/agency.js";
import {
  createOrderFromConversation,
  type DropiDeps,
  loadDropi,
  lowDeliveryBuyer,
  quantityFor,
  resolvePlace,
  uploadOrder,
} from "../orders/service.js";
import type { RealtimeBus } from "../realtime.js";
import { loadProduct } from "../services/catalog.js";
import { advanceLead } from "../services/leads.js";
import { expireHolds, loadStore } from "../services/store.js";
import {
  canWriteFreely,
  qrConversation,
  type SendInput,
  sendToConversation,
  showTyping,
  type WaConfig,
} from "../whatsapp/service.js";
import {
  CONFIRMED_LABEL,
  type HandoffMotivo,
  loadAgentPrompt,
  renderFunnelText,
  runAgentTurn,
  tenantInfo,
} from "./engine.js";
import { lastLocation, sameReply, splitReply, toModelMessages, withImages } from "./format.js";
import { prepareTurnMedia } from "./media.js";

const { conversations, contacts, messages, products, agentRuns, tenantSettings } = schema;

/** Buscador de agencias Servientrega (URL de la plataforma). */
export interface AgencyDeps {
  url: string;
  encryptionKey: string;
  fetchImpl?: typeof fetch;
  /** Ubica referencias del cliente en el mapa (null = no geocodificar). */
  geocoder?: Geocoder | null;
}

export interface AgentDeps {
  db: Database;
  wa: WaConfig;
  bus: RealtimeBus;
  resolveModel: ModelResolver;
  /** Transcribe audios del cliente (si el tenant tiene un proveedor que transcriba). */
  resolveTranscriber?: TranscriberResolver;
  /** Pedidos → Dropi (sin esto, confirmar no crea el pedido). */
  dropi?: Omit<DropiDeps, "db">;
  /** Buscador de agencias Servientrega (URL de la plataforma). */
  agencies?: AgencyDeps;
  /** Dirección aproximada de las ubicaciones GPS del cliente (null = no consultar). */
  geocoder?: Geocoder | null;
  log?: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void };
  /** Pausa con «escribiendo…» entre burbujas (ms por carácter, con tope); 0 en pruebas. */
  typingPaceMs?: number;
  /** El cliente dijo que ya retiró en la agencia o mandó el comprobante (aviso por Telegram). */
  onPickup?: (e: {
    tenantId: string;
    orderId: string;
    kind: "retirado" | "foto";
    source: "ia";
  }) => Promise<unknown>;
  /** La IA pasó la conversación a un humano (aviso por Telegram). */
  onHandoff?: (e: {
    tenantId: string;
    conversationId: string;
    reason: string;
    motivo: HandoffMotivo;
  }) => Promise<unknown>;
}

/** Meta muestra «escribiendo…» hasta 25 s: se renueva mientras la IA piensa. */
const TYPING_REFRESH_MS = 20_000;

const historyQuery = (tx: Tx, conversationId: string) =>
  tx
    .select({
      direction: messages.direction,
      author: messages.author,
      type: messages.type,
      body: messages.body,
      data: messages.data,
    })
    .from(messages)
    // Los mensajes que el equipo eliminó no cuentan para la IA.
    .where(
      and(eq(messages.conversationId, conversationId), sql`${messages.data}->>'deletedAt' is null`),
    )
    // Orden de llegada: el timestamp de Meta viene en segundos y desordena ráfagas.
    .orderBy(desc(messages.createdAt))
    .limit(HISTORY_LIMIT);

/** Turnos de IA permitidos por conversación en 1 hora antes de pasar a un humano. */
export const MAX_TURNS_PER_HOUR = 20;
const HISTORY_LIMIT = 40;
/** Con una respuesta nuestra más reciente que esto, la conversación está en curso. */
const TALKING_WINDOW_MS = 24 * 3600_000;
const HANDOFF_LABEL = "requiere_humano";

type Outcome =
  | { status: "omitido"; reason: string }
  | { status: "embudo" }
  | { status: "ok"; parts: number }
  | { status: "error"; error: string };

/** Motivos por los que la IA no contesta que el asesor tiene que ver en la ficha. */
const VISIBLE_SKIPS = new Set([
  "ia_no_configurada",
  "ventana_cerrada",
  "limite_turnos",
  "producto_no_existe",
  "cerrada",
]);

/**
 * Turno del agente. Además de responder, deja rastro de por qué NO respondió (error del
 * proveedor, límite de turnos, IA sin configurar…) para mostrarlo en la ficha.
 */
export async function runSalesAgent(
  deps: AgentDeps,
  tenantId: string,
  conversationId: string,
): Promise<Outcome> {
  let out: Outcome;
  try {
    out = await salesTurn(deps, tenantId, conversationId);
  } catch (e) {
    const error = (e as Error).message?.slice(0, 500) || "error";
    await recordRun(deps.db, tenantId, conversationId, { status: "error", error }).catch(
      () => null,
    );
    throw e;
  }
  if (out.status === "omitido" && VISIBLE_SKIPS.has(out.reason))
    await recordRun(deps.db, tenantId, conversationId, {
      status: "omitido",
      reply: out.reason,
    }).catch(() => null);
  return out;
}

async function salesTurn(
  deps: AgentDeps,
  tenantId: string,
  conversationId: string,
): Promise<Outcome> {
  const { db } = deps;
  const ctx = await withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ conv: conversations, contact: contacts, qr: qrConversation })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, conversationId));
    if (!row) return null;
    const history = (await historyQuery(tx, conversationId)).reverse();
    const [settings] = await tx.select().from(tenantSettings);
    const [turns] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.conversationId, conversationId),
          eq(agentRuns.status, "ok"),
          gte(agentRuns.createdAt, new Date(Date.now() - 3600_000)),
        ),
      );
    return { ...row, history, settings, turns: turns?.n ?? 0 };
  });
  if (!ctx) return { status: "omitido", reason: "no_existe" };
  const { conv, contact, settings } = ctx;
  const turnHistory = ctx.history;

  // ---------- Guardas ----------
  if (conv.botPaused) return { status: "omitido", reason: "bot_pausado" };
  if (conv.status !== "abierta") return { status: "omitido", reason: "cerrada" };
  if (!canWriteFreely(ctx.qr, conv.lastInboundAt))
    return { status: "omitido", reason: "ventana_cerrada" };
  const last = ctx.history[ctx.history.length - 1];
  if (last?.direction !== "in") return { status: "omitido", reason: "ya_respondido" }; // p. ej. un asesor contestó antes
  if (ctx.turns >= MAX_TURNS_PER_HOUR) {
    await handoff(deps, tenantId, conversationId, "La IA llegó al límite de turnos por hora.");
    return { status: "omitido", reason: "limite_turnos" };
  }

  // ---------- Embudo inicial (sin IA) ----------
  // Solo como primer contacto: si ya estaban conversando cuando se supo el producto, el texto
  // fijo ignoraría lo que el cliente acaba de responder, así que sigue la IA.
  if (conv.productId && !conv.funnelSentAt) {
    const talking = await skipFunnelIfTalking(db, tenantId, conversationId);
    if (!talking && (await sendFunnel(deps, tenantId, conversationId, conv.productId)))
      return { status: "embudo" };
  }

  // ---------- Modelo ----------
  let resolved: Awaited<ReturnType<ModelResolver>>;
  try {
    resolved = await deps.resolveModel(tenantId, "ventas");
  } catch (e) {
    if (e instanceof AiNotConfiguredError)
      return { status: "omitido", reason: "ia_no_configurada" };
    throw e;
  }

  // ---------- «Escribiendo…» mientras la IA piensa ----------
  const typing = () =>
    withTenant(db, tenantId, (tx) => showTyping(tx, deps.wa, conversationId)).catch(() => false);
  void typing();
  const typingTimer = setInterval(() => void typing(), TYPING_REFRESH_MS);
  typingTimer.unref?.();
  try {
    return await think();
  } finally {
    clearInterval(typingTimer);
  }

  async function think(): Promise<Outcome> {
    // ---------- Audios e imágenes del cliente ----------
    const media = await prepareTurnMedia(deps, tenantId, conversationId, {
      vision: resolved.kind ? VISION_KINDS.includes(resolved.kind) : false,
    });
    let history = turnHistory;
    if (media.transcribed > 0)
      history = (
        await withTenant(db, tenantId, (tx) => historyQuery(tx, conversationId))
      ).reverse();

    // ---------- Prompt + modelo con herramientas (motor compartido con el simulador) ----------
    const tenant = await tenantInfo(db, tenantId);
    const prompt = await withTenant(db, tenantId, (tx) =>
      loadAgentPrompt(tx, {
        productId: conv.productId,
        tenantName: tenant.name,
        country: settings?.country ?? tenant.country,
      }),
    );
    if (!prompt) return { status: "omitido", reason: "producto_no_existe" };

    // Inventario propio: vencen los apartados viejos y se lee el stock del producto.
    const store = await withTenant(db, tenantId, async (tx) => {
      const st = await loadStore(tx);
      if (st.mode !== "propio") return null;
      await expireHolds(tx, st);
      const [p] = conv.productId
        ? await tx
            .select({ stock: products.stock })
            .from(products)
            .where(eq(products.id, conv.productId))
        : [];
      return { ...st, stock: p?.stock ?? null };
    });
    const local = store
      ? {
          delivery: store.delivery,
          ficha: storeBlock(store.location),
          currency: store.currency,
          stock: store.stock,
        }
      : null;
    const dropi = deps.dropi && !local ? await loadDropi({ db, ...deps.dropi }, tenantId) : null;
    const delivery = deps.agencies?.url
      ? await agencySettings(db, tenantId, deps.agencies.encryptionKey)
      : { mode: "off" as const, homeCities: [] as string[] };
    const mode = local ? ("off" as const) : delivery.mode;
    // Con inventario propio las agencias se usan si la tienda envía a agencia.
    const agencies = local
      ? local.delivery.agencia
        ? deps.agencies
        : null
      : mode !== "off"
        ? deps.agencies
        : null;
    const geocoder = deps.geocoder ?? deps.agencies?.geocoder ?? null;

    const started = Date.now();
    let turn: Awaited<ReturnType<typeof runAgentTurn>>;
    const calls: { name: string; input: unknown }[] = [];
    try {
      // Posventa: la IA responde con el estado real del pedido (agencia, guía…).
      const [order] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({
            stage: schema.orders.stage,
            dropiOrderId: schema.orders.dropiOrderId,
            trackingCode: schema.orders.trackingCode,
            carrier: schema.orders.carrier,
            total: schema.orders.total,
            currency: schema.orders.currency,
            courier: schema.orders.courier,
            compromiso: sql<boolean>`exists (select 1 from ${schema.orderEvents} e where e.order_id = ${schema.orders.id} and e.payload->>'tipo' = ${COMPROMISO})`,
          })
          .from(schema.orders)
          .where(eq(schema.orders.conversationId, conversationId))
          .orderBy(desc(schema.orders.createdAt))
          .limit(1),
      );
      turn = await runAgentTurn({
        resolved,
        prompt,
        order: order ?? null,
        local,
        agencyOnly: mode === "solo",
        agencyFirst: mode === "primero" ? { homeCities: delivery.homeCities } : null,
        location: lastLocation(history),
        hasProduct: Boolean(conv.productId),
        checkout: (conv.checkoutState ?? {}) as CheckoutState,
        context: {
          now: new Date(),
          timezone: settings?.timezone ?? tenant.timezone,
          customerName: contact.name ?? contact.profileName ?? "desconocido",
          phone: contact.phone,
        },
        messages: withImages(toModelMessages(history), media.images),
        io: {
          saveCheckout: async (state, label) => {
            await saveCheckout(db, tenantId, conversationId, state, label);
            if (label === CONFIRMED_LABEL)
              await onConfirmed(deps, tenantId, conversationId, Boolean(local));
          },
          ...(local && conv.productId
            ? {
                checkStock: (state: CheckoutState) =>
                  withTenant(db, tenantId, async (tx) => {
                    const product = await loadProduct(tx, conv.productId as string);
                    const [p] = await tx
                      .select({ stock: products.stock })
                      .from(products)
                      .where(eq(products.id, conv.productId as string));
                    const pide = product ? quantityFor(product, state.cantidad) : 1;
                    const disponible = p?.stock ?? Number.POSITIVE_INFINITY;
                    return { ok: pide <= disponible, pide, disponible };
                  }),
              }
            : {}),
          handoff: (reason, motivo) => handoff(deps, tenantId, conversationId, reason, motivo),
          ...(dropi?.config.options.commitment.enabled
            ? {
                lowDelivery: async () => {
                  const low = await lowDeliveryBuyer(
                    dropi.client,
                    contact.phone,
                    dropi.config.options.commitment,
                  );
                  if (!low) return null;
                  await markCommitment(db, tenantId, conversationId, low);
                  return { entregas: low.deliveryRate };
                },
              }
            : {}),
          reportPickup: async (withPhoto) => {
            const r = await withTenant(db, tenantId, (tx) =>
              markPickedUp(tx, { conversationId }, { source: "ia", withPhoto }),
            );
            if (!r) return { ok: false, reason: "El pedido no está en la agencia." };
            if (r.alert) {
              deps.bus.publish(tenantId, { type: "conversation", conversationId });
              const kind = r.alert;
              if (deps.onPickup)
                Promise.resolve()
                  .then(() => deps.onPickup?.({ tenantId, orderId: r.orderId, kind, source: "ia" }))
                  .catch((err) =>
                    deps.log?.error(
                      { conversationId, err: (err as Error).message },
                      "falló el aviso de retiro por Telegram",
                    ),
                  );
            }
            return { ok: true };
          },
          ...(dropi
            ? {
                checkCity: (ciudad: string, provincia?: string) =>
                  resolvePlace(dropi.client, dropi.config.options.rateType, ciudad, provincia, db),
              }
            : {}),
          ...(agencies
            ? {
                findAgencies: (texto: string, hint?: { ciudad?: string }) =>
                  findAgencies(agencies.url, texto, agencies.fetchImpl, {
                    ciudad: hint?.ciudad,
                    geocoder: agencies.geocoder,
                    nombreCliente: [contact.name, contact.profileName].filter(Boolean).join(" "),
                  }),
                chooseAgency: (value: string) =>
                  resolveAgency(agencies.url, value, agencies.fetchImpl),
                agenciesNear: async (lat: number, lon: number) => findAgenciesNear(lat, lon),
              }
            : {}),
          ...(geocoder
            ? { reverseGeocode: (lat: number, lon: number) => geocoder.inverso(lat, lon) }
            : {}),
          selectProduct: (productId) =>
            withTenant(db, tenantId, async (tx) => {
              const [p] = await tx
                .select({ id: products.id })
                .from(products)
                .where(and(eq(products.id, productId), eq(products.status, "activo")));
              if (!p) return false;
              await tx
                .update(conversations)
                .set({ productId })
                .where(eq(conversations.id, conversationId));
              await advanceLead(tx, conversationId, "interesado");
              return true;
            }),
        },
      });
    } catch (e) {
      const error = (e as Error).message.slice(0, 500);
      await recordRun(db, tenantId, conversationId, {
        model: resolved.label,
        status: "error",
        latencyMs: Date.now() - started,
        toolCalls: calls,
        error,
      });
      deps.log?.error({ conversationId, err: error }, "falló el agente de ventas");
      return { status: "error", error };
    }
    let { reply, handedOff } = turn;
    const { outbox, usage } = turn;
    calls.push(...turn.calls);

    // ---------- Anti-bucle ----------
    const lastAi = [...history].reverse().find((m) => m.direction === "out" && m.author === "ia");
    if (reply && lastAi && sameReply(reply, lastAi.body) && !handedOff) {
      handedOff = true;
      await handoff(deps, tenantId, conversationId, "La IA iba a repetir la misma respuesta.");
      reply = "";
    }

    // ---------- Envío ----------
    const parts = splitReply(reply, 3);
    const queue: SendInput[] = [
      ...parts.map((body) => ({ kind: "text" as const, body })),
      ...outbox,
    ];
    const pace = deps.typingPaceMs ?? 0;
    for (const [i, input] of queue.entries()) {
      // Entre burbujas: «escribiendo…» y una pausa según el largo, como una persona.
      if (i > 0 && pace > 0) {
        await typing();
        const len = input.kind === "text" ? input.body.length : 40;
        await new Promise((r) => setTimeout(r, Math.min(3500, 600 + len * pace)));
      }
      const msg = await withTenant(db, tenantId, (tx) =>
        sendToConversation(tx, deps.wa, conversationId, input, { kind: "ia" }),
      );
      if (msg) deps.bus.publish(tenantId, { type: "message", conversationId, messageId: msg.id });
    }

    await recordRun(db, tenantId, conversationId, {
      model: resolved.label,
      status: "ok",
      inputTokens: usage.input,
      outputTokens: usage.output,
      cachedTokens: usage.cached,
      steps: usage.steps,
      latencyMs: Date.now() - started,
      toolCalls: calls,
      reply,
    });
    return { status: "ok", parts: queue.length };
  }
}

/**
 * ¿La IA o un asesor ya le escribió al cliente en las últimas 24 h? Entonces el embudo se da
 * por resuelto (se marca) para que tampoco salga más adelante en la misma conversación.
 * Los avisos automáticos («sistema») y los envíos fallidos no cuentan como conversar.
 */
async function skipFunnelIfTalking(
  db: Database,
  tenantId: string,
  conversationId: string,
): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const [reply] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.direction, "out"),
          inArray(messages.author, ["ia", "humano"]),
          ne(messages.status, "fallido"),
          gte(messages.createdAt, new Date(Date.now() - TALKING_WINDOW_MS)),
        ),
      )
      .limit(1);
    if (!reply) return false;
    await tx
      .update(conversations)
      .set({ funnelSentAt: new Date() })
      .where(eq(conversations.id, conversationId));
    return true;
  });
}

/** Mensaje inicial + media "inicial" + pregunta de entrada del producto. */
async function sendFunnel(
  deps: AgentDeps,
  tenantId: string,
  conversationId: string,
  productId: string,
): Promise<boolean> {
  const product = await withTenant(deps.db, tenantId, async (tx) => {
    // Se marca antes de enviar: si dos turnos compiten, solo uno manda el embudo.
    const [claimed] = await tx
      .update(conversations)
      .set({ funnelSentAt: new Date() })
      .where(and(eq(conversations.id, conversationId), sql`${conversations.funnelSentAt} is null`))
      .returning({ id: conversations.id });
    return claimed ? loadProduct(tx, productId) : null;
  });
  if (!product) return false;
  const tenant = await tenantInfo(deps.db, tenantId);
  const [initialMessage = "", entryQuestion = ""] = await withTenant(deps.db, tenantId, (tx) =>
    renderFunnelText(tx, product, tenant, [product.initialMessage, product.entryQuestion]),
  );
  const queue: SendInput[] = [];
  if (initialMessage) queue.push({ kind: "text", body: initialMessage });
  for (const m of product.media.filter((x) => x.usage === "inicial")) {
    if (!["image", "video", "audio", "document"].includes(m.kind)) continue;
    queue.push({
      kind: "media",
      mediaType: m.kind as "image" | "video" | "audio" | "document",
      url: m.url,
      caption: m.caption || undefined,
    });
  }
  if (entryQuestion) queue.push({ kind: "text", body: entryQuestion });
  // Producto sin embudo configurado: que responda la IA directamente.
  if (!queue.length) return false;
  for (const input of queue) {
    const msg = await withTenant(deps.db, tenantId, (tx) =>
      sendToConversation(tx, deps.wa, conversationId, input, { kind: "ia" }),
    );
    if (msg) deps.bus.publish(tenantId, { type: "message", conversationId, messageId: msg.id });
  }
  await recordRun(deps.db, tenantId, conversationId, {
    model: "embudo",
    status: "ok",
    reply: `embudo: ${queue.length} mensajes`,
  });
  return true;
}

async function saveCheckout(
  db: Database,
  tenantId: string,
  conversationId: string,
  state: CheckoutState,
  label?: string,
) {
  await withTenant(db, tenantId, async (tx) => {
    // La ficha del cliente toma el nombre y la ciudad que dio en el chat.
    if (state.nombre?.trim() || state.ciudad?.trim()) {
      const [c] = await tx
        .select({ contactId: conversations.contactId })
        .from(conversations)
        .where(eq(conversations.id, conversationId));
      if (c)
        await tx
          .update(contacts)
          .set({
            ...(state.nombre?.trim()
              ? { name: sql`coalesce(${contacts.name}, ${state.nombre.trim()})` }
              : {}),
            ...(state.ciudad?.trim() ? { city: state.ciudad.trim() } : {}),
          })
          .where(eq(contacts.id, c.contactId));
    }
    await tx
      .update(conversations)
      .set({
        checkoutState: state as Record<string, string>,
        ...(label
          ? {
              labels: sql`(select array_agg(distinct l) from unnest(array_append(${conversations.labels}, ${label})) l)`,
            }
          : {}),
      })
      .where(eq(conversations.id, conversationId));
    // El lead sigue a la etapa de la venta (solo hacia adelante).
    if (state.etapa === "datos") await advanceLead(tx, conversationId, "datos");
    else if (state.etapa === "confirmado") await advanceLead(tx, conversationId, "ganado");
    else if (state.etapa === "cancelado")
      await advanceLead(tx, conversationId, "perdido", { lostReason: "cancelo" });
  });
}

/** Tipo del evento del pedido que marca que se pidió compromiso de entrega. */
const COMPROMISO = "compromiso";

/** Deja en el historial del pedido que la IA pidió compromiso (y por qué). */
async function markCommitment(
  db: Database,
  tenantId: string,
  conversationId: string,
  low: { deliveryRate: number; returnRate: number | null; label: string },
) {
  await withTenant(db, tenantId, async (tx) => {
    const [o] = await tx
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(eq(schema.orders.conversationId, conversationId))
      .orderBy(desc(schema.orders.createdAt))
      .limit(1);
    if (!o) return;
    await tx.insert(schema.orderEvents).values({
      orderId: o.id,
      source: "ia",
      message: `Huella con devoluciones: recibe el ${low.deliveryRate}% de sus pedidos${low.label ? ` (${low.label})` : ""}. La IA le pidió comprometerse a recibirlo.`,
      payload: { tipo: COMPROMISO, ...low },
    });
  });
}

/** El cliente confirmó con la IA: se crea el pedido y, si la tienda lo pide, se sube a Dropi. */
async function onConfirmed(
  deps: AgentDeps,
  tenantId: string,
  conversationId: string,
  /** Inventario propio: el pedido se aparta y nunca se sube a Dropi. */
  ownStock = false,
) {
  if (ownStock) {
    try {
      await createOrderFromConversation(deps.db, tenantId, conversationId, { source: "ia" });
      deps.bus.publish(tenantId, { type: "conversation", conversationId });
    } catch (err) {
      deps.log?.error(
        { conversationId, err: (err as Error).message },
        "no se pudo crear el pedido",
      );
    }
    return;
  }
  if (!deps.dropi) return;
  const dropiDeps: DropiDeps = { db: deps.db, ...deps.dropi };
  try {
    const dropi = await loadDropi(dropiDeps, tenantId);
    const { order, created } = await createOrderFromConversation(
      deps.db,
      tenantId,
      conversationId,
      { source: "ia" },
    );
    deps.bus.publish(tenantId, { type: "conversation", conversationId });
    if (!created) return;
    if (!dropi?.config.options.autoUpload) return;
    // En segundo plano: la respuesta al cliente no espera a Dropi.
    void uploadOrder(dropiDeps, tenantId, order.id, { actor: "ia" })
      .then((r) => {
        if (r.status === "error")
          deps.log?.warn({ orderId: order.id, err: r.error }, "no se subió a Dropi");
        deps.bus.publish(tenantId, { type: "conversation", conversationId });
      })
      .catch((err) => deps.log?.error({ orderId: order.id, err }, "falló la subida a Dropi"));
  } catch (err) {
    deps.log?.error({ conversationId, err: (err as Error).message }, "no se pudo crear el pedido");
  }
}

async function handoff(
  deps: AgentDeps,
  tenantId: string,
  conversationId: string,
  reason: string,
  motivo: HandoffMotivo = "otro",
) {
  await withTenant(deps.db, tenantId, (tx) =>
    tx
      .update(conversations)
      .set({
        botPaused: true,
        handoffReason: reason.slice(0, 300),
        labels: sql`(select array_agg(distinct l) from unnest(array_append(${conversations.labels}, ${HANDOFF_LABEL})) l)`,
      })
      .where(eq(conversations.id, conversationId)),
  );
  deps.bus.publish(tenantId, { type: "conversation", conversationId });
  deps.bus.publish(tenantId, { type: "handoff", conversationId, reason: reason.slice(0, 140) });
  // Aviso por Telegram (cancelación, queja o paso a humano): no frena la respuesta de la IA.
  if (deps.onHandoff)
    Promise.resolve()
      .then(() => deps.onHandoff?.({ tenantId, conversationId, reason, motivo }))
      .catch((err) =>
        deps.log?.error(
          { conversationId, err: (err as Error).message },
          "falló el aviso de Telegram",
        ),
      );
}

async function recordRun(
  db: Database,
  tenantId: string,
  conversationId: string,
  run: Partial<typeof agentRuns.$inferInsert> & { status: string },
) {
  await withTenant(db, tenantId, (tx) =>
    tx.insert(agentRuns).values({ agent: "ventas", ...run, conversationId }),
  );
}
