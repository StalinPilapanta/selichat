"use client";
/**
 * Complementos de pago (Telegram, llamadas con IA, espía de productos):
 * - AddonsWelcome: al entrar al panel, una vez por sesión, ofrece los que la tienda no tiene.
 * - AddonPitch: en cada integración, cómo funciona, qué gana y el botón para activarlo.
 * Activar lo suma a la mensualidad (se cobra con el próximo pago) y se quita cuando quieran.
 */
import { ADDON_KEYS, ADDONS, type AddonKey } from "@chatea/shared";
import { Check, Loader2, PhoneCall, Radar, Send, Sparkles, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { type BillingInfo, useBilling } from "./BillingGate";

export const ADDON_ICON: Record<AddonKey, typeof Send> = {
  telegram: Send,
  llamadas: PhoneCall,
  espia: Radar,
};
const ICON_STYLE: Record<AddonKey, string> = {
  telegram: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300",
  llamadas: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  espia: "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300",
};

const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** Activa o quita un complemento y recarga el cobro. */
function useAddonToggle() {
  const { reload } = useBilling();
  const [busy, setBusy] = useState<AddonKey | null>(null);
  const [error, setError] = useState("");
  const toggle = async (addon: AddonKey, active: boolean) => {
    setBusy(addon);
    setError("");
    try {
      await api("/api/billing/addons", { method: "POST", body: { addon, active } });
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, toggle };
}

/** Texto del botón: en la prueba se «mantiene»; si no, se «activa». */
function ctaLabel(st: BillingInfo["addons"][AddonKey]) {
  return st.included ? `Mantener por ${usd(st.price)}/mes` : `Activar por ${usd(st.price)}/mes`;
}

const SEEN_KEY = (tenantId: string) => `selichat:addons-visto:${tenantId}`;

/** Ventana al entrar: los complementos que la tienda aún no compró, con su precio y gancho. */
export function AddonsWelcome({ tenantId, canManage }: { tenantId: string; canManage: boolean }) {
  const { info } = useBilling();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { busy, error, toggle } = useAddonToggle();

  const missing = info?.addons ? ADDON_KEYS.filter((k) => !info.addons[k].purchased) : [];
  // biome-ignore lint/correctness/useExhaustiveDependencies: solo al llegar el cobro
  useEffect(() => {
    if (!info?.addons || info.blocked || !canManage || !missing.length) return;
    if (pathname.startsWith("/panel/plan")) return;
    if (sessionStorage.getItem(SEEN_KEY(tenantId))) return;
    sessionStorage.setItem(SEEN_KEY(tenantId), "1");
    setOpen(true);
  }, [info, tenantId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open || !info?.addons) return null;
  const trial = info.status === "prueba";

  return (
    <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4">
      <button
        type="button"
        aria-label="Cerrar"
        className="fixed inset-0 cursor-default bg-black/50"
        onClick={() => setOpen(false)}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="addons-title"
        className="relative w-full max-w-3xl rounded-3xl bg-white p-6 shadow-2xl dark:bg-zinc-950"
      >
        <button
          type="button"
          aria-label="Cerrar"
          onClick={() => setOpen(false)}
          className="absolute top-4 right-4 rounded-lg p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          <X className="size-5" />
        </button>
        <div className="flex items-center gap-2 text-brand-700 dark:text-brand-400">
          <Sparkles className="size-4" />
          <span className="text-xs font-semibold tracking-wide uppercase">
            Extras para vender más
          </span>
        </div>
        <h2 id="addons-title" className="mt-1 text-xl font-semibold">
          {trial ? "Ya los tienes gratis en tu prueba" : "Dale superpoderes a tu tienda"}
        </h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">
          {trial
            ? "Pruébalos estos días. Si te sirven, déjalos activos: se suman a tu plan."
            : "Actívalos en un clic. Se suman a tu plan y los quitas cuando quieras."}
        </p>

        <div className="mt-5 grid gap-3 sm:grid-cols-3">
          {missing.map((k) => {
            const a = ADDONS[k];
            const st = info.addons[k];
            const Icon = ADDON_ICON[k];
            return (
              <div
                key={k}
                className="flex flex-col rounded-2xl border border-zinc-200 p-4 dark:border-zinc-800"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={`grid size-9 place-items-center rounded-xl ${ICON_STYLE[k]}`}>
                    <Icon className="size-5" />
                  </span>
                  <span className="text-right">
                    <span className="text-lg font-semibold tabular-nums">{usd(st.price)}</span>
                    <span className="text-xs text-zinc-500">/mes</span>
                  </span>
                </div>
                <h3 className="mt-3 text-sm font-semibold">{a.name}</h3>
                <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">{a.hook}</p>
                <ul className="mt-2 space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                  {a.benefits.slice(0, 2).map((b) => (
                    <li key={b} className="flex gap-1.5">
                      <Check className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                      {b}
                    </li>
                  ))}
                </ul>
                {st.included && (
                  <span className="mt-3 self-start rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                    Gratis en tu prueba
                  </span>
                )}
                <div className="mt-auto space-y-1.5 pt-4">
                  <button
                    type="button"
                    className="btn w-full justify-center"
                    disabled={busy !== null}
                    onClick={() => toggle(k, true)}
                  >
                    {busy === k && <Loader2 className="size-4 animate-spin" />}
                    {ctaLabel(st)}
                  </button>
                  <Link
                    href={a.href}
                    onClick={() => setOpen(false)}
                    className="block text-center text-xs text-brand-700 hover:underline dark:text-brand-400"
                  >
                    Cómo funciona
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        <div className="mt-4 flex justify-end">
          <button type="button" className="btn-ghost text-sm" onClick={() => setOpen(false)}>
            Ahora no
          </button>
        </div>
      </div>
    </div>
  );
}

/** «Plan y pago»: cada complemento con su precio y el botón para activarlo o quitarlo. */
export function AddonList() {
  const { info } = useBilling();
  const { busy, error, toggle } = useAddonToggle();
  if (!info?.addons) return null;
  return (
    <section className="card space-y-3">
      <div>
        <h2 className="text-sm font-semibold">Complementos</h2>
        <p className="text-xs text-zinc-500">
          Se suman a tu plan cada mes. Los activas o quitas cuando quieras.
        </p>
      </div>
      <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {ADDON_KEYS.map((k) => {
          const a = ADDONS[k];
          const st = info.addons[k];
          const Icon = ADDON_ICON[k];
          return (
            <li key={k} className="flex flex-wrap items-center gap-3 py-3">
              <span className={`grid size-9 place-items-center rounded-xl ${ICON_STYLE[k]}`}>
                <Icon className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {a.name}{" "}
                  <span className="font-normal text-zinc-500 tabular-nums">
                    · {usd(st.price)}/mes
                  </span>
                </p>
                <p className="text-xs text-zinc-500">
                  {st.purchased
                    ? "Activo en tu plan."
                    : st.included
                      ? "Gratis en tu prueba. Mantenlo para seguir usándolo."
                      : a.hook}
                </p>
              </div>
              {st.purchased ? (
                <button
                  type="button"
                  className="btn-ghost text-sm"
                  disabled={busy !== null}
                  onClick={() => toggle(k, false)}
                >
                  {busy === k && <Loader2 className="size-4 animate-spin" />}
                  Quitar
                </button>
              ) : (
                <button
                  type="button"
                  className="btn text-sm"
                  disabled={busy !== null}
                  onClick={() => toggle(k, true)}
                >
                  {busy === k && <Loader2 className="size-4 animate-spin" />}
                  {st.included ? "Mantener" : "Activar"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </section>
  );
}

/**
 * Tarjeta de venta de un complemento en su pantalla: gancho, cómo funciona en 3 pasos, qué gana
 * y el botón. Ya comprado, queda una línea discreta para quitarlo.
 */
export function AddonPitch({ addon }: { addon: AddonKey }) {
  const { info } = useBilling();
  const { busy, error, toggle } = useAddonToggle();
  if (!info?.addons) return null;
  const a = ADDONS[addon];
  const st = info.addons[addon];
  const Icon = ADDON_ICON[addon];

  if (st.purchased)
    return (
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-xs text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">
        <Check className="size-3.5 text-emerald-600" />
        <span className="flex-1">
          {a.name} activo · {usd(st.price)}/mes en tu plan
          {info.blocked && " (en pausa hasta que tu pago esté al día)"}
        </span>
        <button
          type="button"
          className="text-zinc-500 underline hover:text-zinc-700"
          disabled={busy !== null}
          onClick={() => {
            if (confirm(`¿Quitar ${a.name}? Deja de funcionar y ya no se cobra.`))
              toggle(addon, false);
          }}
        >
          Quitar
        </button>
        {error && <span className="w-full text-red-600">{error}</span>}
      </div>
    );

  return (
    <section className="mb-6 overflow-hidden rounded-3xl border border-brand-200 bg-gradient-to-br from-brand-50 to-white p-6 dark:border-brand-900 dark:from-brand-950/40 dark:to-zinc-950">
      <div className="flex flex-wrap items-start gap-4">
        <span
          className={`grid size-12 shrink-0 place-items-center rounded-2xl ${ICON_STYLE[addon]}`}
        >
          <Icon className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold">{a.hook}</h2>
          <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-300">
            {a.name} · <b className="tabular-nums">{usd(st.price)}/mes</b>
            {st.included && " · gratis mientras dure tu prueba"}
          </p>
        </div>
      </div>

      <ol className="mt-5 grid gap-3 sm:grid-cols-3">
        {a.steps.map((s, i) => (
          <li key={s} className="rounded-2xl bg-white/70 p-3 text-sm dark:bg-zinc-900/60">
            <span className="grid size-6 place-items-center rounded-full bg-brand-600 text-xs font-semibold text-white">
              {i + 1}
            </span>
            <p className="mt-2 text-zinc-700 dark:text-zinc-200">{s}</p>
          </li>
        ))}
      </ol>

      <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-zinc-700 dark:text-zinc-200">
        {a.benefits.map((b) => (
          <li key={b} className="flex items-center gap-1.5">
            <Check className="size-4 text-emerald-600" />
            {b}
          </li>
        ))}
      </ul>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="btn"
          disabled={busy !== null}
          onClick={() => toggle(addon, true)}
        >
          {busy === addon && <Loader2 className="size-4 animate-spin" />}
          {ctaLabel(st)}
        </button>
        <span className="text-xs text-zinc-500">
          {st.included
            ? "Úsalo gratis ahora; si lo mantienes, se suma a tu plan al terminar la prueba."
            : "Se suma a tu plan desde hoy. Lo quitas cuando quieras."}
        </span>
      </div>
      {!st.active && (
        <p className="mt-3 text-xs text-amber-700 dark:text-amber-400">
          Mientras no lo actives, esta función queda en pausa.
        </p>
      )}
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </section>
  );
}
