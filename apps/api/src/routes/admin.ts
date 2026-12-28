/**
 * Panel del dueño de Selichat (/admin): todas las tiendas, su estado de pago y acciones.
 * Solo para los correos de PLATFORM_ADMIN_EMAILS con el correo confirmado; para cualquier otra
 * cuenta estas rutas no existen (404).
 */

import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type Database, schema, withTenant } from "@chatea/db";
import {
  ADDON_KEYS,
  type AddonKey,
  addonsState,
  billingState,
  extendPaidUntil,
  monthlyTotal,
  PAYMENT_METHOD_KEYS,
  PAYMENT_METHODS,
  paymentInstructionsSchema,
  readAddons,
  TRIAL_DAYS,
} from "@chatea/shared";
import { fromNodeHeaders } from "better-auth/node";
import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { ensureSubscription } from "../billing/service.js";
import type { Mailer } from "../mailer.js";
import { QR_KIND } from "../whatsapp/evolution.js";
import { evolutionFor, type WaConfig } from "../whatsapp/service.js";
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
  /** Complemento: activarlo/quitarlo y su precio para esta tienda (null = el precio base). */
  z.object({
    action: z.literal("addon"),
    addon: z.enum(ADDON_KEYS as [AddonKey, ...AddonKey[]]),
    active: z.boolean(),
    price: z.number().min(0).max(10000).nullable().optional(),
  }),
]);

const manualPaymentSchema = z.object({
  method: z.enum([...PAYMENT_METHOD_KEYS, "manual"]),
  amount: z.number().min(0).max(100000),
  months: z.number().int().min(1).max(24),
  reference: z.string().trim().max(120).default(""),
});

export async function adminRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    mail: Mailer;
    adminEmails: string[];
    webUrl: string;
    /** Para cerrar los WhatsApp por QR y borrar los archivos al eliminar una tienda. */
    wa?: WaConfig;
    uploadDir?: string;
  },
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
            (select coalesce(sum(total), 0) from ${schema.orders}
              where created_at >= ${since30.toISOString()} and stage <> 'cancelado')::float8 as sales,
            (select coalesce(sum(total - supplier_cost - shipping_cost), 0) from ${schema.orders}
              where created_at >= ${since30.toISOString()} and stage <> 'cancelado'
                and supplier_cost is not null and shipping_cost is not null)::float8 as profit,
            (select max(updated_at) from ${schema.conversations}) as last`)) as unknown as {
          wa: number;
          dropi: number;
          ai: number;
          orders: number;
          sales: number;
          profit: number;
          last: string | Date | null;
        }[];
        return {
          whatsapp: (u?.wa ?? 0) > 0,
          dropi: (u?.dropi ?? 0) > 0,
          ai: (u?.ai ?? 0) > 0,
          orders30d: u?.orders ?? 0,
          sales30d: Number(u?.sales ?? 0),
          profit30d: Number(u?.profit ?? 0),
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
        addons: addonsState(sub, now),
        monthlyTotal: monthlyTotal(Number(sub.price), addonsState(sub, now)),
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
        // Mensualidad más complementos de las tiendas al día.
        mrr: stores.filter((s) => s.status === "activa").reduce((a, s) => a + s.monthlyTotal, 0),
        cobradoMes: paidThisMonth.reduce((a, p) => a + Number(p.amount), 0),
        nuevas7d: stores.filter((s) => s.createdAt.getTime() > now.getTime() - 7 * DAY).length,
        nuevas30d: stores.filter((s) => s.createdAt.getTime() > since30.getTime()).length,
        pruebasPorVencer: stores.filter((s) => s.status === "prueba" && s.daysLeft <= 3).length,
        pagosPendientes: pending.reduce((a, p) => a + p.n, 0),
      },
      stores,
    };
  });

  // --- Ventas y ganancias de una tienda por mes ---
  /**
   * Últimos meses (en la hora de la tienda) con pedidos, ventas y ganancia, con la misma regla
   * que el inicio de la tienda: se vende lo no cancelado y la ganancia es total − proveedor −
   * envío de los pedidos que tienen los dos costos (los que no, se cuentan aparte).
   */
  app.get<{ Params: { id: string }; Querystring: { months?: string } }>(
    "/api/admin/stores/:id/sales",
    pre,
    async (req, reply) => {
      const store = await findStore(req.params.id);
      if (!store) return reply.code(404).send({ error: "no_encontrado" });
      const months = Math.min(Math.max(Number(req.query.months) || 12, 1), 36);
      const rows = await withTenant(db, store.id, async (tx) => {
        const [st] = await tx
          .select({ tz: schema.tenantSettings.timezone })
          .from(schema.tenantSettings);
        const tz = st?.tz || "America/Guayaquil";
        const month = sql`date_trunc('month', created_at at time zone ${tz})`;
        const known = sql`(supplier_cost is not null and shipping_cost is not null)`;
        const sold = sql`stage <> 'cancelado'`;
        return (await tx.execute(sql`
          select to_char(${month}, 'YYYY-MM') as month,
            count(*) filter (where ${sold})::int as orders,
            coalesce(sum(total) filter (where ${sold}), 0)::float8 as sales,
            coalesce(sum(total - supplier_cost - shipping_cost) filter (where ${sold} and ${known}), 0)::float8 as profit,
            count(*) filter (where ${sold} and not ${known})::int as "profitMissing",
            count(*) filter (where stage = 'entregado')::int as delivered,
            coalesce(sum(total) filter (where stage = 'entregado'), 0)::float8 as "deliveredSales",
            coalesce(sum(total - supplier_cost - shipping_cost) filter (where stage = 'entregado' and ${known}), 0)::float8 as "deliveredProfit",
            count(*) filter (where stage = 'devolucion')::int as returned,
            count(*) filter (where stage = 'cancelado')::int as cancelled
          from ${schema.orders}
          where created_at >= (date_trunc('month', now() at time zone ${tz})
            - make_interval(months => ${months - 1})) at time zone ${tz}
          group by 1 order by 1 desc`)) as unknown as {
          month: string;
          orders: number;
          sales: number;
          profit: number;
          profitMissing: number;
          delivered: number;
          deliveredSales: number;
          deliveredProfit: number;
          returned: number;
          cancelled: number;
        }[];
      });
      const totals = rows.reduce(
        (a, r) => ({
          orders: a.orders + r.orders,
          sales: a.sales + Number(r.sales),
          profit: a.profit + Number(r.profit),
          delivered: a.delivered + r.delivered,
          deliveredSales: a.deliveredSales + Number(r.deliveredSales),
          deliveredProfit: a.deliveredProfit + Number(r.deliveredProfit),
        }),
        { orders: 0, sales: 0, profit: 0, delivered: 0, deliveredSales: 0, deliveredProfit: 0 },
      );
      return {
        months: rows.map((r) => ({
          ...r,
          sales: Number(r.sales),
          profit: Number(r.profit),
          deliveredSales: Number(r.deliveredSales),
          deliveredProfit: Number(r.deliveredProfit),
        })),
        totals,
      };
    },
  );

  // --- Eliminar tiendas y cuentas ---

  /** Lo que se pierde al borrar la tienda (para mostrarlo antes de confirmar). */
  const storeImpact = (id: string) =>
    withTenant(db, id, async (tx) => {
      const [u] = (await tx.execute(sql`
        select
          (select count(*) from ${schema.orders})::int as orders,
          (select count(*) from ${schema.conversations})::int as conversations,
          (select count(*) from ${schema.contacts})::int as contacts,
          (select count(*) from ${schema.products})::int as products,
          (select count(*) from ${schema.channels})::int as channels`)) as unknown as {
        orders: number;
        conversations: number;
        contacts: number;
        products: number;
        channels: number;
      }[];
      return u ?? { orders: 0, conversations: 0, contacts: 0, products: 0, channels: 0 };
    });

  /** Tienda por id con su dueño, o null. */
  const findStore = async (id: string) => {
    if (!/^[\w-]{1,64}$/.test(id)) return null;
    const [org] = await db
      .select({ id: organization.id, name: organization.name })
      .from(organization)
      .where(eq(organization.id, id))
      .limit(1);
    if (!org) return null;
    const people = await db
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, id));
    return { ...org, people };
  };

  app.get<{ Params: { id: string } }>("/api/admin/stores/:id/impact", pre, async (req, reply) => {
    const org = await findStore(req.params.id);
    if (!org) return reply.code(404).send({ error: "no_encontrado" });
    return { name: org.name, members: org.people.length, ...(await storeImpact(org.id)) };
  });

  /**
   * Borra la tienda y todo lo suyo (pedidos, chats, productos, integraciones, cobros). Pide
   * escribir el nombre exacto. Cierra sus WhatsApp por QR y borra sus archivos subidos. Con
   * `deleteOwner`, borra además la cuenta del dueño si no pertenece a otra tienda.
   * No se puede borrar una tienda de la que el dueño de Selichat es miembro.
   */
  app.delete<{ Params: { id: string }; Body: { confirm?: string; deleteOwner?: boolean } }>(
    "/api/admin/stores/:id",
    pre,
    async (req, reply) => {
      const org = await findStore(req.params.id);
      if (!org) return reply.code(404).send({ error: "no_encontrado" });
      if (org.people.some((p) => p.userId === req.adminId))
        return reply.code(409).send({
          error: "es_tu_tienda",
          message: "No puedes borrar una tienda de la que eres miembro.",
        });
      if ((req.body?.confirm ?? "").trim() !== org.name.trim())
        return reply.code(400).send({
          error: "confirmacion",
          message: "Escribe el nombre exacto de la tienda para confirmar.",
        });

      // WhatsApp por QR: se cierra la sesión y se borra la instancia en Evolution.
      const qr = await withTenant(db, org.id, (tx) =>
        tx
          .select({ name: schema.channels.phoneNumberId })
          .from(schema.channels)
          .where(eq(schema.channels.kind, QR_KIND)),
      );
      if (qr.length && opts.wa?.evolution?.url) {
        const evo = evolutionFor(opts.wa);
        await Promise.all(qr.map((c) => evo.remove(c.name)));
      }

      const owners = org.people.filter((p) => p.role === "owner").map((p) => p.userId);
      // Todo lo de la tienda cuelga de ella: se borra en cascada.
      await db.delete(organization).where(eq(organization.id, org.id));

      let ownerDeleted = false;
      if (req.body?.deleteOwner) {
        for (const uid of owners) {
          if (uid === req.adminId) continue;
          const [other] = await db
            .select({ n: count() })
            .from(member)
            .where(eq(member.userId, uid));
          if ((other?.n ?? 0) === 0) {
            await db.delete(user).where(eq(user.id, uid));
            ownerDeleted = true;
          }
        }
      }

      // Archivos subidos (fotos, comprobantes, audios): su carpeta.
      if (opts.uploadDir) {
        const root = resolve(opts.uploadDir);
        const dir = resolve(root, org.id);
        if (dir.startsWith(`${root}/`))
          await rm(dir, { recursive: true, force: true }).catch(() => null);
      }
      req.log.warn({ store: org.id, admin: req.adminId }, "tienda eliminada por el dueño");
      return { deleted: true, ownerDeleted };
    },
  );

  /** Cuentas que no pertenecen a ninguna tienda (se registraron y no crearon una). */
  app.get("/api/admin/users/orphans", pre, async () => {
    const rows = await db
      .select({ id: user.id, name: user.name, email: user.email, createdAt: user.createdAt })
      .from(user)
      .where(sql`not exists (select 1 from ${member} m where m.user_id = ${user.id})`)
      .orderBy(desc(user.createdAt))
      .limit(200);
    // El dueño de Selichat no se lista (no necesita tienda).
    return rows.filter((r) => !opts.adminEmails.includes(r.email.toLowerCase()));
  });

  /** Borra una cuenta que no pertenece a ninguna tienda (las demás: borrar la tienda). */
  app.delete<{ Params: { id: string } }>("/api/admin/users/:id", pre, async (req, reply) => {
    if (req.params.id === req.adminId)
      return reply.code(409).send({ error: "eres_tu", message: "No puedes borrar tu cuenta." });
    const [u] = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, req.params.id))
      .limit(1);
    if (!u) return reply.code(404).send({ error: "no_encontrado" });
    const [m] = await db.select({ n: count() }).from(member).where(eq(member.userId, u.id));
    if ((m?.n ?? 0) > 0)
      return reply.code(409).send({
        error: "tiene_tienda",
        message: "La cuenta pertenece a una tienda: borra primero la tienda.",
      });
    await db.delete(user).where(eq(user.id, u.id));
    req.log.warn({ user: u.id, admin: req.adminId }, "cuenta eliminada por el dueño");
    return { deleted: true };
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
              : a.action === "addon"
                ? (() => {
                    const stored = readAddons(sub.addons);
                    const prev = stored[a.addon];
                    stored[a.addon] = {
                      active: a.active,
                      price: a.price === undefined ? (prev?.price ?? null) : a.price,
                      since: a.active
                        ? (prev?.active && prev.since) || new Date().toISOString()
                        : null,
                    };
                    return { addons: stored };
                  })()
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
