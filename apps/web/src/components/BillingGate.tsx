"use client";
/**
 * Prueba y pago de la tienda dentro del panel: avisa cuando quedan pocos días y, con la prueba
 * vencida (o la tienda suspendida), deja solo Inicio, perfil, configuración y «Plan y pago».
 */
import {
  type AddonKey,
  type BillingState,
  isPathAllowedWhenBlocked,
  type PaymentInstructions,
  WARN_DAYS,
} from "@chatea/shared";
import { Clock, Lock } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "@/lib/api";

export type BillingPayment = {
  id: string;
  method: string;
  amount: number;
  months: number;
  reference: string;
  receiptUrl: string | null;
  status: "pendiente" | "aprobado" | "rechazado";
  rejectReason: string | null;
  coversUntil: string | null;
  createdAt: string;
};
export type BillingInfo = BillingState & {
  price: number;
  /** Complementos: activo (se puede usar), incluido en la prueba, comprado y su precio. */
  addons: Record<
    AddonKey,
    { active: boolean; included: boolean; purchased: boolean; price: number }
  >;
  /** Mensualidad más complementos comprados. */
  monthlyTotal: number;
  trialDays: number;
  instructions: PaymentInstructions;
  payments: BillingPayment[];
};

const BillingContext = createContext<{ info: BillingInfo | null; reload: () => Promise<void> }>({
  info: null,
  reload: async () => {},
});
export const useBilling = () => useContext(BillingContext);

export const BLOCKED_MESSAGE =
  "Tu prueba terminó. Sigue vendiendo desde WhatsApp: actualiza tu pago para continuar.";

export function BillingGate({
  tenantId,
  children,
}: {
  tenantId: string;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [info, setInfo] = useState<BillingInfo | null>(null);

  const reload = useCallback(async () => {
    try {
      setInfo(await api<BillingInfo>("/api/billing"));
    } catch {
      // Sin datos de cobro no se bloquea nada en pantalla (el API igual protege sus rutas).
    }
  }, []);
  useEffect(() => {
    if (tenantId) reload();
    const again = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [tenantId, reload]);

  const pending = Boolean(info?.payments.some((p) => p.status === "pendiente"));
  const blockedHere = info?.blocked && !isPathAllowedWhenBlocked(pathname);

  return (
    <BillingContext.Provider value={{ info, reload }}>
      {info && !blockedHere && <Banner info={info} pending={pending} />}
      {blockedHere && info ? <Blocked info={info} pending={pending} /> : children}
    </BillingContext.Provider>
  );
}

function Banner({ info, pending }: { info: BillingInfo; pending: boolean }) {
  const pathname = usePathname();
  if (pathname.startsWith("/panel/plan")) return null;
  if (info.blocked)
    return (
      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/60 dark:text-red-100">
        <Lock className="size-4 shrink-0" />
        <span className="flex-1">
          {pending
            ? "Recibimos tu comprobante y lo estamos revisando. Apenas se apruebe, tu tienda vuelve a funcionar."
            : info.status === "suspendida"
              ? "Tu tienda está suspendida. Actualiza tu pago o escríbenos para reactivarla."
              : BLOCKED_MESSAGE}
        </span>
        <Link href="/panel/plan" className="btn">
          {pending ? "Ver estado" : "Actualizar pago"}
        </Link>
      </div>
    );
  const ending =
    (info.status === "prueba" || info.status === "activa") && info.daysLeft <= WARN_DAYS;
  if (!ending) return null;
  const days = info.daysLeft === 1 ? "1 día" : `${info.daysLeft} días`;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100">
      <Clock className="size-4 shrink-0" />
      <span className="flex-1">
        {info.status === "prueba"
          ? `Te ${info.daysLeft === 1 ? "queda" : "quedan"} ${days} de prueba gratis.`
          : `Tu mes pagado termina en ${days}.`}{" "}
        {pending
          ? "Tu comprobante está en revisión."
          : "Paga a tiempo para que la IA no se detenga."}
      </span>
      {!pending && (
        <Link href="/panel/plan" className="btn">
          Pagar ahora
        </Link>
      )}
    </div>
  );
}

function Blocked({ info, pending }: { info: BillingInfo; pending: boolean }) {
  return (
    <div className="mx-auto mt-10 max-w-lg rounded-3xl border border-zinc-200 bg-white p-8 text-center shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-red-50 text-red-600 dark:bg-red-950 dark:text-red-300">
        <Lock className="size-6" />
      </span>
      <h1 className="mt-4 text-xl font-semibold">
        {info.status === "suspendida" ? "Tu tienda está suspendida" : "Tu prueba terminó"}
      </h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
        {pending
          ? "Ya recibimos tu comprobante y lo estamos revisando. Apenas se apruebe, se abre todo de nuevo."
          : info.status === "suspendida"
            ? "Actualiza tu pago o escríbenos para reactivarla."
            : "Sigue vendiendo desde WhatsApp: actualiza tu pago para continuar."}
      </p>
      <p className="mt-1 text-xs text-zinc-500">
        Tus mensajes de WhatsApp siguen llegando a la bandeja; la IA vuelve a responder al pagar.
      </p>
      <div className="mt-6 flex justify-center gap-2">
        <Link href="/panel/plan" className="btn">
          {pending ? "Ver estado del pago" : `Pagar $${info.price.toFixed(0)} al mes`}
        </Link>
        <Link href="/panel" className="btn-ghost">
          Ir a Inicio
        </Link>
      </div>
    </div>
  );
}
