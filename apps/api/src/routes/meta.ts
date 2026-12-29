/**
 * Integraciones → Meta: ventas de anuncios de clic a WhatsApp reportadas a Meta.
 * Todo es por tienda (RLS): la configuración, el píxel de cada número y el historial.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { metaConversionsSchema, readMetaConversions } from "@chatea/shared";
import { and, desc, eq, gte, isNotNull, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Auth } from "../auth.js";
import { metaErrorText } from "../meta/conversions.js";
import { requireTenant } from "../plugins/tenant.js";
import { CHANNEL_ARCHIVED } from "../whatsapp/archived.js";
import { graphFor, type WaConfig } from "../whatsapp/service.js";

const { channels, orderEvents, orders, tenantSettings } = schema;

export async function metaRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; wa: WaConfig },
) {
  const { auth, db, wa } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);

  app.get("/api/meta-conversions", { preHandler: anyMember }, async (req) =>
    withTenant(db, req.ctx.tenantId, async (tx) => {
      const [settings] = await tx
        .select({ meta: tenantSettings.metaConversions })
        .from(tenantSettings)
        .limit(1);
      const numbers = await tx
        .select({
          id: channels.id,
          name: channels.name,
          displayPhone: channels.displayPhone,
          status: channels.status,
          datasetId: channels.metaDatasetId,
        })
        .from(channels)
        .where(and(eq(channels.kind, "whatsapp"), ne(channels.status, CHANNEL_ARCHIVED)))
        .orderBy(channels.createdAt);
      const since = new Date(Date.now() - 30 * 24 * 3600_000);
      const recent = await tx
        .select({
          orderId: orderEvents.orderId,
          stage: orderEvents.stage,
          message: orderEvents.message,
          payload: orderEvents.payload,
          createdAt: orderEvents.createdAt,
          customer: orders.customer,
          total: orders.total,
          currency: orders.currency,
        })
        .from(orderEvents)
        .innerJoin(orders, eq(orders.id, orderEvents.orderId))
        .where(and(eq(orderEvents.source, "meta"), gte(orderEvents.createdAt, since)))
        .orderBy(desc(orderEvents.createdAt))
        .limit(20);
      const [totals] = await tx
        .select({
          sent: sql<number>`(count(*) filter (where ${orderEvents.stage} = 'enviado'
            and ${orderEvents.payload}->>'mode' = 'real'))::int`,
          tests: sql<number>`(count(*) filter (where ${orderEvents.stage} = 'enviado'
            and ${orderEvents.payload}->>'mode' = 'prueba'))::int`,
          errors: sql<number>`(count(*) filter (where ${orderEvents.stage} = 'error'))::int`,
        })
        .from(orderEvents)
        .where(and(eq(orderEvents.source, "meta"), gte(orderEvents.createdAt, since)));
      return {
        config: readMetaConversions(settings?.meta),
        numbers,
        recent: recent.map((r) => ({
          orderId: r.orderId,
          ok: r.stage === "enviado",
          mode: (r.payload as { mode?: string } | null)?.mode ?? null,
          message: r.message,
          createdAt: r.createdAt,
          customer: [r.customer?.nombre, r.customer?.apellido].filter(Boolean).join(" "),
          total: r.total,
          currency: r.currency,
        })),
        totals: totals ?? { sent: 0, tests: 0, errors: 0 },
      };
    }),
  );

  app.put("/api/meta-conversions", { preHandler: admins }, async (req, reply) => {
    const body = metaConversionsSchema.omit({ activatedAt: true }).safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    const next = body.data;
    if (next.enabled && next.mode === "prueba" && !next.testCode)
      return reply.code(400).send({
        error: "sin_codigo_prueba",
        message: "Pega el código de prueba de Meta (Administrador de eventos → Probar eventos).",
      });
    if (next.enabled && next.mode === "real" && !next.confirmedNoDuplicates)
      return reply.code(400).send({
        error: "sin_confirmar",
        message: "Confirma que ninguna otra herramienta reporta las ventas de estos números.",
      });
    return withTenant(db, req.ctx.tenantId, async (tx) => {
      if (next.enabled) {
        const [withPixel] = await tx
          .select({ id: channels.id })
          .from(channels)
          .where(isNotNull(channels.metaDatasetId))
          .limit(1);
        if (!withPixel)
          return reply.code(400).send({
            error: "sin_pixel",
            message: "Primero crea el píxel de WhatsApp de al menos un número.",
          });
      }
      const [current] = await tx
        .select({ meta: tenantSettings.metaConversions })
        .from(tenantSettings)
        .limit(1);
      const prev = readMetaConversions(current?.meta);
      // Solo cuentan los pedidos creados desde que se activó (no se reporta lo de antes).
      const activatedAt = next.enabled
        ? prev.enabled && prev.activatedAt
          ? prev.activatedAt
          : new Date().toISOString()
        : undefined;
      const value = { ...next, activatedAt };
      await tx
        .insert(tenantSettings)
        .values({ metaConversions: value })
        .onConflictDoUpdate({ target: tenantSettings.tenantId, set: { metaConversions: value } });
      await tx.insert(schema.auditLog).values({
        actorUserId: req.ctx.userId,
        action: "meta_conversions.updated",
        target: `${next.enabled ? next.mode : "apagado"}:${next.trigger}`,
      });
      return { config: value };
    });
  });

  /**
   * Crea (o reutiliza) el píxel de WhatsApp del número. Si Meta ya tenía uno, se avisa: puede
   * que otra herramienta esté reportando ventas de ese número y se duplicarían.
   */
  app.post<{ Params: { id: string } }>(
    "/api/meta-conversions/numbers/:id/pixel",
    { preHandler: admins },
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "no_encontrado" });
      const [ch] = await withTenant(db, req.ctx.tenantId, (tx) =>
        tx.select().from(channels).where(eq(channels.id, req.params.id)).limit(1),
      );
      if (!ch) return reply.code(404).send({ error: "no_encontrado" });
      try {
        const graph = graphFor(ch, wa);
        const existing = await graph.findDataset(ch.wabaId);
        const datasetId = existing ?? (await graph.createDataset(ch.wabaId));
        await withTenant(db, req.ctx.tenantId, (tx) =>
          tx.update(channels).set({ metaDatasetId: datasetId }).where(eq(channels.id, ch.id)),
        );
        return { datasetId, existed: Boolean(existing) };
      } catch (e) {
        return reply.code(400).send({ error: "meta", message: metaErrorText(e) });
      }
    },
  );
}
