"use client";
/**
 * Switch siempre visible del tipo de tienda (Dropshipping | Inventario propio), como acceso
 * directo a Configuración → Tipo de tienda. Antes de cambiar muestra qué va a cambiar; si falta
 * la ficha del local, lleva a Configuración para completarla.
 */
import { INVENTORY_MODE_LABEL, type InventoryMode } from "@chatea/shared";
import { Store, Truck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { createPortal } from "react-dom";
import { MODE_CHANGES } from "@/components/settings/StoreSettings";
import { ErrorText } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useCanManageStore, useStoreMode } from "@/lib/store-mode";

const OPTIONS: { mode: InventoryMode; label: string; icon: typeof Store }[] = [
  { mode: "dropshipping", label: "Dropshipping", icon: Truck },
  { mode: "propio", label: "Inventario propio", icon: Store },
];

export function InventoryModeSwitch({ className = "" }: { className?: string }) {
  const store = useStoreMode();
  const canEdit = useCanManageStore();
  const router = useRouter();
  const [target, setTarget] = useState<InventoryMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!store.loaded) return null;

  async function confirm() {
    if (!target) return;
    // Retiro en el local sin ficha: primero hay que completar los datos del local.
    if (target === "propio" && store.delivery.local && !store.locationReady) {
      setTarget(null);
      router.push("/panel/configuracion?modo=propio#tienda");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await store.save({
        inventoryMode: target,
        location: store.location,
        delivery: store.delivery,
      });
      setTarget(null);
      router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <fieldset
        aria-label="Tipo de tienda"
        className={`inline-flex shrink-0 rounded-full border border-zinc-200 bg-zinc-50 p-0.5 text-xs dark:border-zinc-800 dark:bg-zinc-900 ${className}`}
        title={canEdit ? "Tipo de tienda" : "Solo el dueño o un administrador puede cambiarlo"}
      >
        {OPTIONS.map(({ mode, label, icon: Icon }) => {
          const on = store.inventoryMode === mode;
          return (
            <button
              key={mode}
              type="button"
              aria-pressed={on}
              disabled={!canEdit && !on}
              onClick={() => {
                if (!on && canEdit) {
                  setError("");
                  setTarget(mode);
                }
              }}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                on
                  ? "bg-white text-brand-700 shadow-sm dark:bg-zinc-800 dark:text-brand-300"
                  : "text-zinc-500 hover:text-zinc-800 disabled:cursor-not-allowed disabled:hover:text-zinc-500 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          );
        })}
      </fieldset>

      {/* Portal: el encabezado tiene backdrop-blur, que encierra a los elementos «fixed». */}
      {target &&
        createPortal(
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
            <button
              type="button"
              className="absolute inset-0 cursor-default"
              aria-label="Cerrar"
              onClick={() => setTarget(null)}
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="modo-titulo"
              className="relative w-full max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-xl dark:bg-zinc-950"
            >
              <h2 id="modo-titulo" className="text-lg font-semibold">
                ¿Cambiar a {INVENTORY_MODE_LABEL[target]}?
              </h2>
              <ul className="list-disc space-y-1.5 pl-5 text-sm text-zinc-600 dark:text-zinc-400">
                {MODE_CHANGES[target].map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
              <p className="text-xs text-zinc-500">
                Los pedidos que ya existen no cambian. Puedes volver al otro tipo cuando quieras.
              </p>
              {target === "propio" && store.delivery.local && !store.locationReady && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                  Primero completa los datos de tu local (dirección, horario, mapa): te llevo a
                  Configuración.
                </p>
              )}
              <ErrorText>{error}</ErrorText>
              <div className="flex justify-end gap-2">
                <button type="button" className="btn-ghost" onClick={() => setTarget(null)}>
                  Cancelar
                </button>
                <button type="button" className="btn" disabled={busy} onClick={confirm}>
                  {busy
                    ? "Guardando…"
                    : target === "propio" && store.delivery.local && !store.locationReady
                      ? "Completar datos del local"
                      : "Confirmar"}
                </button>
              </div>
              <button
                type="button"
                className="text-xs text-brand-700 hover:underline dark:text-brand-400"
                onClick={() => {
                  setTarget(null);
                  router.push(`/panel/configuracion?modo=${target}#tienda`);
                }}
              >
                Ver todas las opciones en Configuración →
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
