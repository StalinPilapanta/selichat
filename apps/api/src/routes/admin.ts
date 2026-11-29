/**
 * Panel del dueño de Selichat (/admin): todas las tiendas, su estado de pago y acciones.
 * Solo para los correos de PLATFORM_ADMIN_EMAILS con el correo confirmado; para cualquier otra
 * cuenta estas rutas no existen (404).
 */
import { type Database, schema, withTenant } from "@chatea/db";
import {
  billingState,
  extendPaidUntil,
  PAYMENT_METHOD_KEYS,
  PAYMENT_METHODS,
  paymentInstructionsSchema,
  TRIAL_DAYS,
} from "@chatea/shared";
import { fromNodeHeaders } from "better-auth/node";
import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { ensureSubscription } from "../billing/service.js";
import type { Mailer } from "../mailer.js";
import { loadInstructions } from "./billing.js";

const { organization, member, user, subscriptions, payments, platformSettings } = schema;
const DAY = 24 * 3600_000;

declare module "fastify" {
  interface FastifyRequest {
    adminId?: string;
  }
}

const storeActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("extend_trial"), days: z.number().int().min(1).max(365) }),
  z.object({ action: z.literal("suspend"), value: z.boolean() }),
  z.object({ action: z.literal("exempt"), value: z.boolean() }),
  z.object({ action: z.literal("price"), price: z.number().min(0).max(10000) }),
  z.object({ action: z.literal("notes"), notes: z.string().max(1000) }),
]);

const manualPaymentSchema = z.object({
  method: z.enum([...PAYMENT_METHOD_KEYS, "manual"]),
  amount: z.number().min(0).max(100000),
  months: z.number().int().min(1).max(24),
  reference: z.string().trim().max(120).default(""),
});

export async function adminRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; mail: Mailer; adminEmails: string[]; webUrl: string },
) {
  const { auth, db } = opts;

  /** Solo el dueño de Selichat; para el resto la ruta «no existe». */
  const platformAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    const email = session?.user.email?.toLowerCase();
    if (!session || !email || !session.user.emailVerified || !opts.adminEmails.includes(email))
      return reply.code(404).send({ error: "no_encontrado" });
    req.adminId = session.user.id;
  };
  const pre = { preHandler: platformAdmin };

  app.get("/api/admin/me", pre, async () => ({ admin: true }));

  // --- Resumen: métricas y todas las tiendas ---
  app.get("/api/admin/overview", pre, async () => {
    const now = new Date();
    const orgs = await db.select().from(organization).orderBy(desc(organization.createdAt));
    // Tiendas sin suscripción todavía: todas de una vez (prueba desde su registro).
    await db.execute(sql`
      insert into ${subscriptions} (tenant_id, trial_ends_at)
      select id, created_at + make_interval(days => ${TRIAL_DAYS}) from ${organization}
      on conflict do nothing`);
    const subs = await db.select().from(subscriptions);
    const subBy = new Map(subs.map((s) => [s.tenantId, s]));

    const owners = await db
      .select({
        orgId: member.organizationId,
        name: user.name,
        email: user.email,
        phone: user.phone,
        lastLogin: user.updatedAt,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.role, "owner"));
    const ownerBy = new Map(owners.map((o) => [o.orgId, o]));
    const team = await db
      .select({ orgId: member.organizationId, n: count() })
      .from(member)
      .groupBy(member.organizationId);
    const teamBy = new Map(team.map((t) => [t.orgId, t.n]));

    const pending = await db
      .select({ tenantId: payments.tenantId, n: count() })
      .from(payments)
      .where(eq(payments.status, "pendiente"))
      .groupBy(payments.tenantId);
    const pendingBy = new Map(pending.map((p) => [p.tenantId, p.n]));

    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const paidThisMonth = await db
      .select({ amount: payments.amount })
      .from(payments)
      .where(and(eq(payments.status, "aprobado"), gte(payments.reviewedAt, monthStart)));

    // Uso de cada tienda (sus tablas tienen RLS: se consulta con su tenant).
    const since30 = new Date(now.getTime() - 30 * DAY);
    const storeRow = async (
      o: (typeof orgs)[number],
      sub: typeof schema.subscriptions.$inferSelect,
    ) => {
      // Una sola consulta por tienda (sus tablas tienen RLS: se lee con su tenant).
      const usage = await withTenant(db, o.id, async (tx) => {
        const [u] = (await tx.execute(sql`
          select
            (select count(*) from ${schema.channels} where status = 'activo')::int as wa,
            (select count(*) from ${schema.integrations} where kind = 'dropi')::int as dropi,
            (select count(*) from ${schema.aiProviders})::int as ai,
            (select count(*) from ${schema.orders} where created_at >= ${since30.toISOString()})::int as orders,
            (select max(updated_at) from ${schema.conversations}) as last`)) as unknown as {
          wa: number;
          dropi: number;
          ai: number;
          orders: number;
          last: string | Date | null;
        }[];
        return {
          whatsapp: (u?.wa ?? 0) > 0,
          dropi: (u?.dropi ?? 0) > 0,
          ai: (u?.ai ?? 0) > 0,
          orders30d: u?.orders ?? 0,
          lastActivity: u?.last ? new Date(u.last) : null,
        };
      });
      const owner = ownerBy.get(o.id);
      return {
        id: o.id,
        name: o.name,
        createdAt: o.createdAt,
        owner: owner ? { name: owner.name, email: owner.email, phone: owner.phone } : null,
        teamSize: teamBy.get(o.id) ?? 0,
        price: Number(sub.price),
        notes: sub.notes,
        suspended: sub.suspended,
        exempt: sub.exempt,
        pendingPayments: pendingBy.get(o.id) ?? 0,
        ...billingState(sub, now),
        ...usage,
      };
    };
    // Varias tiendas a la vez, sin acaparar las conexiones de la base.
    const stores: Awaited<ReturnType<typeof storeRow>>[] = [];
    const withSub = orgs.flatMap((o) => {
      const sub = subBy.get(o.id);
      return sub ? [[o, sub] as const] : [];
    });
    for (let i = 0; i < withSub.length; i += 6) {
      const batch = withSub.slice(i, i + 6);
      stores.push(...(await Promise.all(batch.map(([o, sub]) => storeRow(o, sub)))));
    }

    const by = (s: string) => stores.filter((x) => x.status === s).length;
    return {
      metrics: {
        total: stores.length,
        prueba: by("prueba"),
        activa: by("activa"),
        vencida: by("vencida"),
        suspendida: by("suspendida"),
        sinCobro: by("sin_cobro"),
        mrr: stores.filter((s) => s.status === "activa").reduce((a, s) => a + s.price, 0),
        cobradoMes: paidThisMonth.reduce((a, p) => a + Number(p.amount), 0),
        nuevas7d: stores.filter((s) => s.createdAt.getTime() > now.getTime() - 7 * DAY).length,
        nuevas30d: stores.filter((s) => s.createdAt.getTime() > since30.getTime()).length,
        pruebasPorVencer: stores.filter((s) => s.status === "prueba" && s.daysLeft <= 3).length,
        pagosPendientes: pending.reduce((a, p) => a + p.n, 0),
      },
      stores,
    };
  });

  // --- Acciones por tienda ---
  app.patch<{ Params: { id: string } }>("/api/admin/stores/:id", pre, async (req, reply) => {
    const body = storeActionSchema.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    const [org] = await db
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, req.params.id))
      .limit(1);
    if (!org) return reply.code(404).send({ error: "no_encontrado" });
    const sub = await ensureSubscription(db, org.id);
    const a = body.data;
    const set =
      a.action === "extend_trial"
        ? {
            // Suma desde el final de la prueba, o desde hoy si ya terminó.
            trialEndsAt: new Date(Math.max(sub.trialEndsAt.getTime(), Date.now()) + a.days * DAY),
          }
        : a.action === "suspend"
          ? { suspended: a.value }
          : a.action === "exempt"
            ? { exempt: a.value }
            : a.action === "price"
              ? { price: a.price.toFixed(2) }
              : { notes: a.notes };
    const [row] = await db
      .update(subscriptions)
      .set(set)
      .where(eq(subscriptions.tenantId, org.id))
      .returning();
    return row ? billingState(row) : reply.code(404).send({ error: "no_encontrado" });
  });

  /** Pago registrado por el dueño (sin comprobante de la tienda): queda aprobado. */
  app.post<{ Params: { id: string } }>(
    "/api/admin/stores/:id/payments",
    pre,
    async (req, reply) => {
      const body = manualPaymentSchema.safeParse(req.body);
      if (!body.success)
        return reply
          .code(400)
          .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
      const [org] = await db
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.id, req.params.id))
        .limit(1);
      if (!org) return reply.code(404).send({ error: "no_encontrado" });
      const sub = await ensureSubscription(db, org.id);
      const until = extendPaidUntil(sub, body.data.months);
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          tenantId: org.id,
          method: body.data.method,
          amount: body.data.amount.toFixed(2),
          months: body.data.months,
          reference: body.data.reference,
          status: "aprobado",
          reviewedBy: req.adminId,
          reviewedAt: new Date(),
          coversUntil: until,
        });
        await tx
          .update(subscriptions)
          .set({ paidUntil: until })
          .where(eq(subscriptions.tenantId, org.id));
      });
      return { paidUntil: until.toISOString() };
    },
  );

  // --- Comprobantes ---
  app.get<{ Querystring: { status?: string } }>("/api/admin/payments", pre, async (req) => {
    const status = ["pendiente", "aprobado", "rechazado"].includes(req.query.status ?? "")
      ? (req.query.status as string)
      : undefined;
    const rows = await db
      .select({ p: payments, store: organization.name })
      .from(payments)
      .innerJoin(organization, eq(organization.id, payments.tenantId))
      .where(status ? eq(payments.status, status) : undefined)
      .orderBy(desc(payments.createdAt))
      .limit(200);
    return rows.map(({ p, store }) => ({
      id: p.id,
      tenantId: p.tenantId,
      store,
      method: p.method,
      methodLabel: PAYMENT_METHODS[p.method as keyof typeof PAYMENT_METHODS] ?? "Registrado a mano",
      amount: Number(p.amount),
      months: p.months,
      reference: p.reference,
      receiptUrl: p.receiptUrl,
      status: p.status,
      rejectReason: p.rejectReason,
      coversUntil: p.coversUntil,
      createdAt: p.createdAt,
      reviewedAt: p.reviewedAt,
    }));
  });

  /** Avisa por correo al dueño de la tienda (si falla, la revisión igual queda hecha). */
  const notifyStore = async (tenantId: string, subject: string, text: string) => {
    const [owner] = await db
      .select({ email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, tenantId), eq(member.role, "owner")))
      .limit(1);
    if (owner) await opts.mail({ to: owner.email, subject, text }).catch(() => null);
  };

  app.post<{ Params: { id: string }; Body: { months?: number } }>(
    "/api/admin/payments/:id/approve",
    pre,
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "no_encontrado" });
      const months = z.number().int().min(1).max(24).optional().safeParse(req.body?.months);
      const result = await db.transaction(async (tx) => {
        const [p] = await tx
          .select()
          .from(payments)
          .where(and(eq(payments.id, req.params.id), eq(payments.status, "pendiente")))
          .for("update")
          .limit(1);
        if (!p) return null;
        const sub = await ensureSubscription(db, p.tenantId);
        const m = (months.success && months.data) || p.months;
        const until = extendPaidUntil(sub, m);
        await tx
          .update(payments)
          .set({
            status: "aprobado",
            months: m,
            reviewedBy: req.adminId,
            reviewedAt: new Date(),
            coversUntil: until,
          })
          .where(eq(payments.id, p.id));
        await tx
          .update(subscriptions)
          .set({ paidUntil: until })
          .where(eq(subscriptions.tenantId, p.tenantId));
        return { tenantId: p.tenantId, until };
      });
      if (!result)
        return reply
          .code(409)
          .send({ error: "ya_revisado", message: "Este comprobante ya fue revisado." });
      await notifyStore(
        result.tenantId,
        "Recibimos tu pago de Selichat",
        `¡Gracias! Tu pago fue aprobado. Tu tienda queda activa hasta el ${result.until.toLocaleDateString("es-EC")}.\n\n${opts.webUrl}/panel`,
      );
      return { paidUntil: result.until.toISOString() };
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/api/admin/payments/:id/reject",
    pre,
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "no_encontrado" });
      const reason = String(req.body?.reason ?? "")
        .trim()
        .slice(0, 300);
      if (!reason)
        return reply
          .code(400)
          .send({ error: "datos_invalidos", message: "Escribe por qué se rechaza." });
      const [p] = await db
        .update(payments)
        .set({
          status: "rechazado",
          rejectReason: reason,
          reviewedBy: req.adminId,
          reviewedAt: new Date(),
        })
        .where(and(eq(payments.id, req.params.id), eq(payments.status, "pendiente")))
        .returning();
      if (!p)
        return reply
          .code(409)
          .send({ error: "ya_revisado", message: "Este comprobante ya fue revisado." });
      await notifyStore(
        p.tenantId,
        "No pudimos confirmar tu pago de Selichat",
        `Revisamos tu comprobante y no pudimos confirmarlo: ${reason}\n\nPuedes enviarlo de nuevo en ${opts.webUrl}/panel/plan`,
      );
      return { ok: true };
    },
  );

  // --- A dónde pagan las tiendas ---
  app.get("/api/admin/payment-instructions", pre, async () => loadInstructions(db));

  app.put("/api/admin/payment-instructions", pre, async (req, reply) => {
    const body = paymentInstructionsSchema.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    await db
      .insert(platformSettings)
      .values({ key: "payment_instructions", value: body.data })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value: body.data } });
    return body.data;
  });
}
