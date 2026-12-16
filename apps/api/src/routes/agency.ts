/**
 * Vista «En agencia»: pedidos que esperan retiro, su gestión (qué dijo el cliente) y el
 * recordatorio a mano. Solo lee y anota; el estado del pedido lo sigue mandando Dropi.
 */
import { type Database, schema, withTenant } from "@chatea/db";
import { FOLLOWUP_CHANNEL, FOLLOWUP_RESULT, PICKUP_MANUAL } from "@chatea/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import {
  agencySummary,
  type FollowupInput,
  listAgencyOrders,
  listFollowups,
  markPickedUp,
  recordFollowup,
} from "../orders/agency.js";
import { requireTenant } from "../plugins/tenant.js";

const { orders, orderEvents, tenantSettings, user } = schema;

const followupBody = z.object({
  channel: z.enum(Object.keys(FOLLOWUP_CHANNEL) as [string, ...string[]]),
  result: z.enum(Object.keys(FOLLOWUP_RESULT) as [string, ...string[]]),
  note: z.string().trim().max(300).default(""),
  promisedFor: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  /** Próxima gestión (fecha y hora ISO). */
  nextAt: z
    .string()
    .max(40)
    .refine((v) => !Number.isNaN(Date.parse(v)))
    .nullable()
    .optional(),
});
const isUuid = (v: string) => z.uuid().safeParse(v).success;

const pickupBody = z.object({
  /** null = borrar la anotación (vuelve a «avisado» o «sin contactar»). */
  status: z.enum(PICKUP_MANUAL as [string, ...string[]]).nullable(),
  note: z.string().trim().max(300).default(""),
  /** Día en que dijo que retira. */
  promisedFor: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
});

const LABEL: Record<string, string> = {
  confirmo: "confirmó que retira",
  no_contesta: "no contesta",
  retirado: "ya retiró, falta que Servientrega lo registre",
  no_quiere: "ya no lo quiere",
};

export async function agencyRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    /** Envía ahora el recordatorio de retiro; devuelve si salió. */
    remind: (tenantId: string, orderId: string) => Promise<boolean>;
    /** Aviso por Telegram de «ya retiró» marcado por un asesor. */
    onPickup?: (e: {
      tenantId: string;
      orderId: string;
      kind: "retirado" | "foto";
      source: "humano";
    }) => Promise<unknown>;
  },
) {
  const { auth, db } = opts;
  const anyMember = requireTenant(auth, db);

  app.get("/api/orders/agency", { preHandler: anyMember }, async (req) => {
    const list = await withTenant(db, req.ctx.tenantId, async (tx) => {
      const [st] = await tx.select({ tz: tenantSettings.timezone }).from(tenantSettings);
      return listAgencyOrders(tx, Date.now(), st?.tz || "America/Guayaquil");
    });
    return { summary: agencySummary(list), orders: list };
  });

  /** Anota la gestión del retiro (o la borra). */
  app.put<{ Params: { id: string } }>(
    "/api/orders/:id/pickup",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = pickupBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
      const b = body.data;
      if (b.status === "retirado") {
        const r = await withTenant(db, req.ctx.tenantId, (tx) =>
          markPickedUp(
            tx,
            { orderId: req.params.id },
            { source: "humano", by: req.ctx.userId, note: b.note },
          ),
        );
        if (!r) return reply.code(404).send({ error: "no_existe" });
        if (r.alert === "retirado")
          opts
            .onPickup?.({
              tenantId: req.ctx.tenantId,
              orderId: r.orderId,
              kind: "retirado",
              source: "humano",
            })
            .catch((err) =>
              req.log.error({ err: (err as Error).message }, "falló el aviso de retiro"),
            );
        return { ok: true };
      }
      const ok = await withTenant(db, req.ctx.tenantId, async (tx) => {
        const [o] = await tx
          .select({ id: orders.id, stage: orders.stage })
          .from(orders)
          .where(eq(orders.id, req.params.id));
        if (!o) return false;
        await tx
          .update(orders)
          .set({
            pickup: b.status
              ? {
                  status: b.status,
                  note: b.note,
                  promisedFor: b.status === "confirmo" ? (b.promisedFor ?? null) : null,
                  by: req.ctx.userId,
                  at: new Date().toISOString(),
                }
              : null,
          })
          .where(eq(orders.id, o.id));
        await tx.insert(orderEvents).values({
          orderId: o.id,
          source: "humano",
          stage: o.stage,
          message: b.status
            ? `Gestión de retiro: ${LABEL[b.status]}${b.promisedFor && b.status === "confirmo" ? ` (${b.promisedFor})` : ""}${b.note ? ` — ${b.note}` : ""}.`
            : "Gestión de retiro borrada.",
          payload: { gestion: b.status, by: req.ctx.userId },
        });
        return true;
      });
      return ok ? { ok: true } : reply.code(404).send({ error: "no_existe" });
    },
  );

  /** Registra un intento de gestión (llamada, WhatsApp…) con quién lo hizo. */
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/followups",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const body = followupBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
      const [me] = await db
        .select({ name: user.name })
        .from(user)
        .where(eq(user.id, req.ctx.userId));
      const b = body.data as FollowupInput;
      const r = await withTenant(db, req.ctx.tenantId, (tx) =>
        recordFollowup(
          tx,
          req.params.id,
          { ...b, nextAt: b.nextAt ? new Date(b.nextAt).toISOString() : null },
          { id: req.ctx.userId, name: me?.name ?? "" },
        ),
      );
      if (!r) return reply.code(404).send({ error: "no_existe" });
      if (r.alert === "retirado")
        opts
          .onPickup?.({
            tenantId: req.ctx.tenantId,
            orderId: r.orderId,
            kind: "retirado",
            source: "humano",
          })
          .catch((err) =>
            req.log.error({ err: (err as Error).message }, "falló el aviso de retiro"),
          );
      return { ok: true };
    },
  );

  /** Historial de la gestión del retiro (equipo, avisos automáticos e IA). */
  app.get<{ Params: { id: string } }>(
    "/api/orders/:id/followups",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const items = await withTenant(db, req.ctx.tenantId, (tx) =>
        listFollowups(tx, req.params.id),
      );
      return { items };
    },
  );

  /** Envía ahora el recordatorio de retiro al cliente. */
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/pickup/remind",
    { preHandler: anyMember },
    async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "no_existe" });
      const [o] = await withTenant(db, req.ctx.tenantId, (tx) =>
        tx.select({ id: orders.id }).from(orders).where(eq(orders.id, req.params.id)),
      );
      if (!o) return reply.code(404).send({ error: "no_existe" });
      const sent = await opts.remind(req.ctx.tenantId, o.id).catch(() => false);
      return sent
        ? { ok: true }
        : reply.code(409).send({
            error: "no_enviado",
            message:
              "No se envió: revisa en el historial del pedido el motivo (aviso de recordatorio apagado, sin chat de WhatsApp o sin plantilla fuera de las 24 h).",
          });
    },
  );
}
