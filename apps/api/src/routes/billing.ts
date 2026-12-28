/**
 * Plan y pago de la tienda: estado de la prueba o del mes pagado, a dónde pagar y envío del
 * comprobante. El dueño de Selichat lo aprueba en su panel (/admin).
 */
import { type Database, schema } from "@chatea/db";
import {
  ADDON_KEYS,
  type AddonKey,
  addonsState,
  monthlyTotal,
  PAYMENT_METHODS,
  paymentSubmissionSchema,
  readAddons,
  readPaymentInstructions,
  TRIAL_DAYS,
} from "@chatea/shared";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { ensureSubscription, tenantBilling } from "../billing/service.js";
import type { Mailer } from "../mailer.js";
import { requireTenant } from "../plugins/tenant.js";

const { payments, platformSettings, organization, subscriptions } = schema;
/** Comprobantes en revisión a la vez por tienda (evita que se llene la bandeja del dueño). */
const MAX_PENDING = 3;

export async function loadInstructions(db: Database) {
  const [row] = await db
    .select({ value: platformSettings.value })
    .from(platformSettings)
    .where(eq(platformSettings.key, "payment_instructions"))
    .limit(1);
  return readPaymentInstructions(row?.value);
}

export async function billingRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; mail: Mailer; adminEmails: string[]; webUrl: string },
) {
  const { auth, db } = opts;
  const anyMember = requireTenant(auth, db);
  const admins = requireTenant(auth, db, ["owner", "admin"]);

  app.get("/api/billing", { preHandler: anyMember }, async (req) => {
    const { sub, state } = await tenantBilling(db, req.ctx.tenantId);
    const instructions = await loadInstructions(db);
    const list = await db
      .select()
      .from(payments)
      .where(eq(payments.tenantId, req.ctx.tenantId))
      .orderBy(desc(payments.createdAt))
      .limit(20);
    const addons = addonsState(sub);
    return {
      ...state,
      price: Number(sub.price),
      addons,
      /** Mensualidad más los complementos que activó (lo que paga cada mes). */
      monthlyTotal: monthlyTotal(Number(sub.price), addons),
      trialDays: TRIAL_DAYS,
      instructions,
      payments: list.map((p) => ({
        id: p.id,
        method: p.method,
        amount: Number(p.amount),
        months: p.months,
        reference: p.reference,
        receiptUrl: p.receiptUrl,
        status: p.status,
        rejectReason: p.rejectReason,
        coversUntil: p.coversUntil,
        createdAt: p.createdAt,
      })),
    };
  });

  /**
   * La tienda activa o quita un complemento. Se suma a su mensualidad desde ya (se cobra con el
   * próximo pago); con la tienda vencida no funciona hasta que pague.
   */
  app.post("/api/billing/addons", { preHandler: admins }, async (req, reply) => {
    const body = z
      .object({ addon: z.enum(ADDON_KEYS as [AddonKey, ...AddonKey[]]), active: z.boolean() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "datos_invalidos" });
    const sub = await ensureSubscription(db, req.ctx.tenantId);
    const stored = readAddons(sub.addons);
    const prev = stored[body.data.addon];
    stored[body.data.addon] = {
      active: body.data.active,
      price: prev?.price ?? null,
      since: body.data.active ? (prev?.active && prev.since) || new Date().toISOString() : null,
    };
    await db
      .update(subscriptions)
      .set({ addons: stored })
      .where(eq(subscriptions.tenantId, req.ctx.tenantId));
    const addons = addonsState({ ...sub, addons: stored });
    return { addons, monthlyTotal: monthlyTotal(Number(sub.price), addons) };
  });

  app.post("/api/billing/payments", { preHandler: admins }, async (req, reply) => {
    const body = paymentSubmissionSchema.safeParse(req.body);
    if (!body.success)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: body.error.issues[0]?.message });
    const { method, amount, months, reference, receiptUrl } = body.data;
    // El comprobante tiene que ser un archivo subido por esta tienda.
    if (receiptUrl && !new URL(receiptUrl).pathname.startsWith(`/api/files/${req.ctx.tenantId}/`))
      return reply
        .code(400)
        .send({ error: "datos_invalidos", message: "Sube el comprobante desde aquí." });
    if (!receiptUrl && !reference)
      return reply.code(400).send({
        error: "datos_invalidos",
        message: "Sube la foto del comprobante o escribe el número de referencia.",
      });
    const pending = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.tenantId, req.ctx.tenantId), eq(payments.status, "pendiente")));
    if (pending.length >= MAX_PENDING)
      return reply.code(409).send({
        error: "muchos_pendientes",
        message: "Ya tienes comprobantes en revisión. Te avisamos apenas los revisemos.",
      });
    const [row] = await db
      .insert(payments)
      .values({
        tenantId: req.ctx.tenantId,
        method,
        amount: amount.toFixed(2),
        months,
        reference,
        receiptUrl: receiptUrl ?? null,
        submittedBy: req.ctx.userId,
      })
      .returning();

    // Aviso al dueño de Selichat (si falla el correo, el comprobante igual queda guardado).
    const [org] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, req.ctx.tenantId))
      .limit(1);
    const store = org?.name ?? "Una tienda";
    const text = [
      `${store} envió un comprobante de pago.`,
      `Método: ${PAYMENT_METHODS[method]}`,
      `Monto: $${amount.toFixed(2)} (${months} ${months === 1 ? "mes" : "meses"})`,
      ...(reference ? [`Referencia: ${reference}`] : []),
      "",
      `Revísalo en ${opts.webUrl}/admin/pagos`,
    ].join("\n");
    for (const to of opts.adminEmails)
      opts
        .mail({ to, subject: `Nuevo comprobante: ${store} · $${amount.toFixed(2)}`, text })
        .catch((err) => req.log.error({ err }, "no se pudo avisar del comprobante"));

    return reply.code(201).send({ id: row?.id, status: "pendiente" });
  });
}
