/**
 * Cobro de Selichat: 14 días gratis y luego una mensualidad. Mientras la tienda no paga, solo
 * entra a Inicio, su perfil, la configuración de la tienda y la página de pago.
 */
import { z } from "zod";

export const TRIAL_DAYS = 14;
export const MONTHLY_PRICE = 50;
/** Desde cuántos días antes de vencer se avisa en el panel. */
export const WARN_DAYS = 3;

export type BillingStatus = "prueba" | "activa" | "vencida" | "suspendida" | "sin_cobro";

export const BILLING_STATUS_LABEL: Record<BillingStatus, string> = {
  prueba: "En prueba",
  activa: "Al día",
  vencida: "Vencida",
  suspendida: "Suspendida",
  sin_cobro: "Sin cobro",
};

export interface SubscriptionLike {
  trialEndsAt: Date | string;
  paidUntil: Date | string | null;
  suspended: boolean;
  exempt: boolean;
}

const DAY = 24 * 3600_000;
const toDate = (d: Date | string) => (d instanceof Date ? d : new Date(d));

/** Estado de la tienda y cuántos días le quedan (prueba o mes pagado). */
export function billingState(s: SubscriptionLike, now = new Date()) {
  const trialEnds = toDate(s.trialEndsAt);
  const paid = s.paidUntil ? toDate(s.paidUntil) : null;
  const status: BillingStatus = s.suspended
    ? "suspendida"
    : s.exempt
      ? "sin_cobro"
      : paid && paid > now
        ? "activa"
        : trialEnds > now
          ? "prueba"
          : "vencida";
  const until = status === "activa" ? paid : status === "prueba" ? trialEnds : null;
  const daysLeft = until ? Math.max(0, Math.ceil((until.getTime() - now.getTime()) / DAY)) : 0;
  return {
    status,
    blocked: status === "vencida" || status === "suspendida",
    /** Días hasta que termina la prueba o el mes pagado (0 si ya venció). */
    daysLeft,
    endsAt: until?.toISOString() ?? null,
    trialEndsAt: trialEnds.toISOString(),
    paidUntil: paid?.toISOString() ?? null,
  };
}
export type BillingState = ReturnType<typeof billingState>;

/**
 * Hasta cuándo queda pagado al sumar meses: desde el final de lo que ya tenía (prueba o mes
 * pagado), o desde hoy si ya venció. Pagar antes de tiempo no hace perder días.
 */
export function extendPaidUntil(s: SubscriptionLike, months: number, now = new Date()) {
  const starts = [now, toDate(s.trialEndsAt), s.paidUntil ? toDate(s.paidUntil) : now];
  const end = new Date(Math.max(...starts.map((d) => d.getTime())));
  end.setUTCMonth(end.getUTCMonth() + months);
  return end;
}

/** Pantallas que siguen abiertas con la tienda vencida o suspendida. */
export const BLOCKED_ALLOWED_PATHS = [
  "/panel",
  "/panel/perfil",
  "/panel/configuracion",
  "/panel/plan",
];
export const isPathAllowedWhenBlocked = (pathname: string) =>
  BLOCKED_ALLOWED_PATHS.includes(pathname.replace(/\/$/, "") || "/panel");

export const PAYMENT_METHODS = {
  transferencia: "Transferencia bancaria",
  deuna: "Deuna",
  payphone: "Payphone",
  dropi: "Transferencia entre wallets de Dropi",
} as const;
export type PaymentMethod = keyof typeof PAYMENT_METHODS;
export const PAYMENT_METHOD_KEYS = Object.keys(PAYMENT_METHODS) as [
  PaymentMethod,
  ...PaymentMethod[],
];

const text = (max = 120) => z.string().trim().max(max).default("");

/** A dónde paga la tienda: lo configura el dueño de Selichat en su panel. */
export const paymentInstructionsSchema = z.object({
  transferencia: z
    .object({
      enabled: z.boolean().default(false),
      banco: text(),
      tipoCuenta: text(40),
      numeroCuenta: text(40),
      titular: text(),
      identificacion: text(20),
    })
    .prefault({}),
  deuna: z
    .object({ enabled: z.boolean().default(false), numero: text(20), titular: text() })
    .prefault({}),
  payphone: z
    .object({
      enabled: z.boolean().default(false),
      /** Link de cobro de Payphone. */
      link: z
        .string()
        .trim()
        .max(300)
        .refine((v) => !v || /^https:\/\//.test(v), "El link de Payphone debe empezar con https://")
        .default(""),
    })
    .prefault({}),
  dropi: z
    .object({
      enabled: z.boolean().default(false),
      /** Correo o usuario de la wallet de Dropi que recibe. */
      cuenta: text(),
      titular: text(),
    })
    .prefault({}),
  /** Nota que ve la tienda debajo de los métodos. */
  nota: text(400),
});
export type PaymentInstructions = z.infer<typeof paymentInstructionsSchema>;

export const readPaymentInstructions = (raw: unknown): PaymentInstructions =>
  paymentInstructionsSchema.safeParse(raw ?? {}).data ?? paymentInstructionsSchema.parse({});

/** Comprobante que envía la tienda. */
export const paymentSubmissionSchema = z.object({
  method: z.enum(PAYMENT_METHOD_KEYS),
  amount: z.coerce.number().positive("Escribe el monto que pagaste.").max(100000),
  months: z.coerce.number().int().min(1).max(12).default(1),
  reference: z.string().trim().max(120).default(""),
  receiptUrl: z.url().nullable().optional(),
});
export type PaymentSubmission = z.infer<typeof paymentSubmissionSchema>;
