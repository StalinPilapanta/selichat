/**
 * Suscripción de cada tienda a Selichat. Las tiendas nuevas reciben la prueba al primer uso
 * (desde su fecha de registro); el estado se calcula con billingState (@chatea/shared).
 */
import { type Database, schema } from "@chatea/db";
import { type AddonKey, addonsState, billingState, TRIAL_DAYS } from "@chatea/shared";
import { eq } from "drizzle-orm";

const { subscriptions, organization } = schema;
export type Subscription = typeof subscriptions.$inferSelect;

/** Suscripción de la tienda; si no tiene, la crea con la prueba desde que se registró. */
export async function ensureSubscription(db: Database, tenantId: string): Promise<Subscription> {
  const [found] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  if (found) return found;
  const [org] = await db
    .select({ createdAt: organization.createdAt })
    .from(organization)
    .where(eq(organization.id, tenantId))
    .limit(1);
  const start = org?.createdAt ?? new Date();
  await db
    .insert(subscriptions)
    .values({ tenantId, trialEndsAt: new Date(start.getTime() + TRIAL_DAYS * 24 * 3600_000) })
    .onConflictDoNothing();
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  return row as Subscription;
}

export async function tenantBilling(db: Database, tenantId: string, now = new Date()) {
  const sub = await ensureSubscription(db, tenantId);
  return { sub, state: billingState(sub, now) };
}

/** Complementos de la tienda (Telegram, llamadas, espía): activo, incluido en la prueba, precio. */
export async function tenantAddons(db: Database, tenantId: string, now = new Date()) {
  return addonsState(await ensureSubscription(db, tenantId), now);
}

/** ¿La tienda puede usar este complemento ahora? */
export async function hasAddon(db: Database, tenantId: string, addon: AddonKey) {
  return (await tenantAddons(db, tenantId))[addon].active;
}

/**
 * Acciones del API que piden un complemento. Ver la configuración siempre se puede (ahí se
 * ofrece); usarlo o configurarlo, solo con el complemento. Desconectar (DELETE) siempre.
 */
export function addonForRequest(method: string, url: string): AddonKey | null {
  const path = url.split("?")[0] ?? "";
  const m = method.toUpperCase();
  if (path === "/api/spy" || path.startsWith("/api/spy/")) return "espia";
  if (m === "GET" || m === "DELETE") return null;
  if (path.startsWith("/api/integrations/telegram")) return "telegram";
  if (path === "/api/integrations/llamadas/test") return "llamadas";
  return null;
}

/** ¿La tienda está vencida o suspendida? (la IA no atiende y el panel queda limitado). */
export async function isTenantBlocked(db: Database, tenantId: string) {
  return (await tenantBilling(db, tenantId)).state.blocked;
}

/** Rutas del API que siguen abiertas con la tienda bloqueada (Inicio, configuración, pago). */
const OPEN_WHEN_BLOCKED = [
  "/api/me",
  "/api/nav",
  "/api/dashboard",
  "/api/today",
  "/api/settings",
  "/api/billing",
  "/api/uploads",
];
export const apiOpenWhenBlocked = (url: string) => {
  const path = url.split("?")[0] ?? "";
  return OPEN_WHEN_BLOCKED.some((p) => path === p || path.startsWith(`${p}/`));
};
