/**
 * Inventario propio: tipo de tienda (switch dropshipping / inventario propio), ficha del local,
 * formas de entrega, stock de los productos y acciones de los pedidos que no van a Dropi
 * (enviado, vendido). Las tiendas en dropshipping no usan estas rutas.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import {
  agencyLabel,
  locationReady,
  type OrderStage,
  OWN_STOCK_STAGES,
  storeModeSchema,
} from "@chatea/shared";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { agencyBlockFromRegistro } from "../carriers/agency-info.js";
import { requireTenant } from "../plugins/tenant.js";
import type { RealtimeBus } from "../realtime.js";
import { syncLeadFromOrder } from "../services/leads.js";
import { adjustStock, loadStore, StockError, type StoreConfig } from "../services/store.js";
import {
  canWriteFreely,
  qrConversation,
  sendToConversation,
  type WaConfig,
} from "../whatsapp/service.js";

const { tenantSettings, products, stockMovements, orders, orderEvents, conversations, auditLog } =
  schema;
const isUuid = (v: string) => z.uuid().safeParse(v).success;

const stockBody = z
  .object({
    /** Suma o resta unidades (entrada de mercadería, venta en mostrador…). */
    delta: z.number().int().min(-100000).max(100000).optional(),
    /** Fija el disponible; null = dejar de controlar el stock del producto. */
    set: z.number().int().min(0).max(1000000).nullable().optional(),
    reason: z.enum(["entrada", "ajuste", "venta_local"]).default("ajuste"),
    note: z.string().trim().max(200).default(""),
  })
  .refine((b) => b.delta !== undefined || b.set !== undefined, "Indica delta o set");

const actionBody = z.object({
  action: z.enum(["enviado", "vendido"]),
  /** Enviado: número de guía y transportadora (opcionales). */
  trackingCode: z.string().trim().max(60).optional(),
  carrier: z.string().trim().max(60).optional(),
  /** Avisar al cliente por WhatsApp (si la ventana de 24 h está abierta). */
  notify: z.boolean().default(true),
});

/** Etapas desde las que se puede marcar «vendido» un pedido de inventario propio. */
const SELLABLE: OrderStage[] = [...OWN_STOCK_STAGES, "en_transito"];

const publicStore = (s: StoreConfig) => ({
  inventoryMode: s.mode,
  location: s.location,
  delivery: s.delivery,
  currency: s.currency,
  locationReady: locationReady(s.location),
});

export async function storeRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; wa: WaConfig; bus: RealtimeBus },
) {
  const { auth, db, wa, bus } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);

  // ---------- Tipo de tienda, local y entregas ----------
  app.get("/api/settings/store", { preHandler: anyMember }, async (req) =>
    publicStore(await withTenant(db, req.ctx.tenantId, loadStore)),
  );

  app.put("/api/settings/store", { preHandler: admins }, async (req, reply) => {
    const body = storeModeSchema.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    const { inventoryMode, location, delivery } = body.data;
    if (inventoryMode === "propio" && !delivery.local && !delivery.domicilio && !delivery.agencia)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: "Activa al menos una forma de entrega." });
    if (inventoryMode === "propio" && delivery.local && !locationReady(location))
      return reply.code(400).send({
        error: "datos_invalidos",
        message: "Para retiro en el local, completa el nombre y la dirección del local.",
      });
    const values = { inventoryMode, storeLocation: location, localDelivery: delivery };
    return withTenant(db, req.ctx.tenantId, async (tx) => {
      await tx
        .insert(tenantSettings)
        .values(values)
        .onConflictDoUpdate({ target: tenantSettings.tenantId, set: values });
      await tx
        .insert(auditLog)
        .values({ actorUserId: req.ctx.userId, action: "store.updated", target: inventoryMode });
      return publicStore(await loadStore(tx));
    });
  });

  // ---------- Stock ----------
  app.get<{ Params: { id: string } }>(
    "/api/products/:id/stock",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const res = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [p] = await tx
          .select({ stock: products.stock })
          .from(products)
          .where(eq(products.id, req.params.id));
        if (!p) return null;
        const movements = await tx
          .select()
          .from(stockMovements)
          .where(eq(stockMovements.productId, req.params.id))
          .orderBy(desc(stockMovements.createdAt))
          .limit(50);
        return { stock: p.stock, movements };
      });
      return res ?? reply.code(404).send({ error: "no_existe" });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/products/:id/stock",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = stockBody.safeParse(req.body);
      if (!body.success)
        return reply
          .code(400)
          .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
      try {
        const stock = await withTenant(db, req.ctx.tenantId, (tx) =>
          adjustStock(tx, req.params.id, { ...body.data, userId: req.ctx.userId }),
        );
        return { stock };
      } catch (e) {
        if (e instanceof StockError)
          return reply.code(409).send({ error: "stock", message: e.message });
        throw e;
      }
    },
  );

  // ---------- Pedidos de inventario propio: enviado y vendido ----------
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/own-stock",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = actionBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
      const b = body.data;
      const res = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [o] = await tx.select().from(orders).where(eq(orders.id, req.params.id));
        if (!o) return { code: 404, error: "no_existe" } as const;
        if (o.dropiOrderId)
          return {
            code: 409,
            error: "ya_en_dropi",
            message: "Este pedido está en Dropi: su estado lo actualiza Dropi.",
          } as const;
        const stage = o.stage as OrderStage;
        const allowed =
          b.action === "enviado"
            ? stage === "por_entregar" || stage === "por_enviar"
            : SELLABLE.includes(stage);
        if (!allowed)
          return {
            code: 409,
            error: "etapa",
            message:
              b.action === "enviado"
                ? "Solo se marcan como enviados los pedidos por entregar o por enviar."
                : "Este pedido ya no está pendiente de entregar.",
          } as const;
        const next: OrderStage = b.action === "enviado" ? "en_transito" : "entregado";
        const carrier =
          b.carrier?.toUpperCase() || (o.customer.agencia ? "SERVIENTREGA" : o.carrier);
        await tx
          .update(orders)
          .set({
            stage: next,
            ...(b.action === "enviado"
              ? { trackingCode: b.trackingCode || o.trackingCode, carrier }
              : {}),
          })
          .where(eq(orders.id, o.id));
        await tx.insert(orderEvents).values({
          orderId: o.id,
          source: "humano",
          stage: next,
          message:
            b.action === "enviado"
              ? `Enviado${b.trackingCode ? ` con guía ${b.trackingCode}` : ""}${carrier ? ` (${carrier})` : ""}.`
              : "Marcado como vendido (entregado al cliente).",
        });
        if (o.conversationId) await syncLeadFromOrder(tx, o.conversationId, next);

        // Aviso al cliente por WhatsApp (solo con la ventana de 24 h abierta).
        let notified = false;
        if (b.notify && o.conversationId) {
          const [conv] = await tx
            .select({ lastInboundAt: conversations.lastInboundAt, qr: qrConversation })
            .from(conversations)
            .where(eq(conversations.id, o.conversationId));
          if (conv && canWriteFreely(conv.qr, conv.lastInboundAt)) {
            const nombre = o.customer.nombre?.trim().split(/\s+/)[0] ?? "";
            const producto = o.items[0]?.name ?? "tu pedido";
            const guia = b.trackingCode || o.trackingCode;
            const text =
              b.action === "vendido"
                ? `🎉 ¡Gracias por tu compra${nombre ? `, ${nombre}` : ""}! Esperamos que disfrutes ${producto}. Cualquier duda, aquí estamos.`
                : [
                    `📦 ¡Tu pedido ya va en camino${nombre ? `, ${nombre}` : ""}!`,
                    guia && `🔖 Guía: ${guia}${carrier ? ` (${carrier})` : ""}`,
                    o.customer.agencia &&
                      `Lo retiras en 👇\n${agencyBlockFromRegistro(o.customer.agencia) || agencyLabel(o.customer.agencia)}`,
                  ]
                    .filter(Boolean)
                    .join("\n");
            const msg = await sendToConversation(
              tx,
              wa,
              o.conversationId,
              { kind: "text", body: text },
              { kind: "sistema" },
            ).catch(() => null);
            if (msg) {
              notified = true;
              bus.publish(req.ctx.tenantId, {
                type: "message",
                conversationId: o.conversationId,
                messageId: msg.id,
              });
            }
          }
        }
        return {
          code: 200,
          stage: next,
          notified,
          conversationId: o.conversationId,
        } as const;
      });
      if (res.code !== 200) return reply.code(res.code).send(res);
      if (res.conversationId)
        bus.publish(req.ctx.tenantId, { type: "conversation", conversationId: res.conversationId });
      return { ok: true, stage: res.stage, notified: res.notified };
    },
  );
}
