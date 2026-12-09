"use client";
/**
 * Configuración → Tipo de tienda (dropshipping / inventario propio) y, con inventario propio,
 * la ficha del local y las formas de entrega que ofrece el bot.
 */
import {
  chargeText,
  DEFAULT_CHARGE_MESSAGE,
  type InventoryMode,
  LOCAL_DELIVERIES,
  LOCAL_DELIVERY_LABEL,
  type LocalDeliveryConfig,
  type StoreLocation,
  storeBlock,
} from "@chatea/shared";
import { Boxes, MapPin, Store, Truck } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useStoreMode } from "@/lib/store-mode";

/** Qué cambia al elegir cada tipo de tienda (también lo muestra el switch del encabezado). */
export const MODE_CHANGES: Record<InventoryMode, string[]> = {
  dropshipping: [
    "Los pedidos se suben a Dropi y avanzan con sus estados (guía, en camino, en agencia).",
    "El bot pide ciudad y dirección o agencia, y cotiza con Dropi.",
    "El producto usa el ID de Dropi; el stock lo maneja el proveedor.",
  ],
  propio: [
    "El bot pregunta cómo lo recibe: retiro en tu local, envío a domicilio o a agencia Servientrega.",
    "Los pedidos quedan apartados (no se suben a Dropi) y tú los marcas como enviados o vendidos.",
    "Cada producto puede llevar su stock: baja al apartar y vuelve si el cliente no viene.",
  ],
};

const FIELDS: { key: keyof StoreLocation; label: string; placeholder: string; wide?: boolean }[] = [
  { key: "nombre", label: "Nombre del local", placeholder: "Selichat Store" },
  { key: "telefono", label: "Teléfono", placeholder: "099 999 9999" },
  {
    key: "direccion",
    label: "Dirección",
    placeholder: "Av. Amazonas N24-15 y Colón, Quito",
    wide: true,
  },
  { key: "referencia", label: "Referencia", placeholder: "Frente al parque, local 3", wide: true },
  { key: "horario", label: "Horario", placeholder: "Lun–Vie 09:00–18:00 · Sáb 09:00–13:00" },
  { key: "mapaUrl", label: "Enlace de Google Maps", placeholder: "https://maps.app.goo.gl/…" },
];

export function StoreSettings({ canEdit }: { canEdit: boolean }) {
  const store = useStoreMode();
  const [mode, setMode] = useState<InventoryMode>(store.inventoryMode);
  const [location, setLocation] = useState<StoreLocation>(store.location);
  const [delivery, setDelivery] = useState<LocalDeliveryConfig>(store.delivery);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  // Al cargar (o al cambiar desde el encabezado) se toma lo guardado.
  useEffect(() => {
    if (!store.loaded) return;
    setLocation(store.location);
    setDelivery(store.delivery);
    // El switch del encabezado puede mandar aquí con ?modo=propio para completar el local.
    const wanted = new URLSearchParams(window.location.search).get("modo");
    setMode(wanted === "propio" || wanted === "dropshipping" ? wanted : store.inventoryMode);
  }, [store.loaded, store.inventoryMode, store.location, store.delivery]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await store.save({ inventoryMode: mode, location, delivery });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
      if (window.location.search) window.history.replaceState(null, "", "/panel/configuracion");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const own = mode === "propio";
  const setLoc = (k: keyof StoreLocation, v: string) => setLocation((l) => ({ ...l, [k]: v }));
  const preview = storeBlock(location);

  return (
    <form onSubmit={save} id="tienda" className="card scroll-mt-20 space-y-5">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
          <Boxes className="size-5" />
        </span>
        <div>
          <h2 className="font-semibold">Tipo de tienda</h2>
          <p className="mt-0.5 text-sm text-zinc-500">
            Cambia cómo el bot cierra la venta y cómo se manejan los pedidos. También lo puedes
            cambiar desde el botón de arriba.
          </p>
        </div>
      </div>

      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={!canEdit}>
        <legend className="sr-only">Tipo de tienda</legend>
        {(["dropshipping", "propio"] as const).map((m) => (
          <label
            key={m}
            className={`cursor-pointer rounded-2xl border p-4 text-sm transition ${
              mode === m
                ? "border-brand-500 bg-brand-50 ring-1 ring-brand-500 dark:bg-brand-950"
                : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800"
            }`}
          >
            <input
              type="radio"
              name="inventoryMode"
              className="sr-only"
              checked={mode === m}
              onChange={() => setMode(m)}
            />
            <span className="flex items-center gap-2 font-semibold">
              {m === "propio" ? <Store className="size-4" /> : <Truck className="size-4" />}
              {m === "propio" ? "Inventario propio" : "Dropshipping (Dropi)"}
            </span>
            <ul className="mt-2 list-disc space-y-1 pl-4 text-zinc-600 dark:text-zinc-400">
              {MODE_CHANGES[m].map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </label>
        ))}
      </fieldset>

      {own && (
        <fieldset
          className="space-y-5 border-t border-zinc-200 pt-5 dark:border-zinc-800"
          disabled={!canEdit}
        >
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
              <MapPin className="size-5" />
            </span>
            <div>
              <h3 className="font-semibold">Local y entregas</h3>
              <p className="mt-0.5 text-sm text-zinc-500">
                El bot envía esta ficha cuando el cliente retira o pregunta dónde quedan.
              </p>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {FIELDS.map((f) => (
              <label key={f.key} className={`block ${f.wide ? "sm:col-span-2" : ""}`}>
                <span className="label">{f.label}</span>
                <input
                  className="input"
                  value={location[f.key]}
                  placeholder={f.placeholder}
                  onChange={(e) => setLoc(f.key, e.target.value)}
                />
              </label>
            ))}
          </div>
          {preview && (
            <div>
              <span className="label">Así la ve el cliente</span>
              <p className="whitespace-pre-wrap rounded-2xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
                {preview.replace(/\*/g, "")}
              </p>
            </div>
          )}

          <div className="space-y-2">
            <span className="label">Formas de entrega que ofrece el bot</span>
            {LOCAL_DELIVERIES.map((k) => (
              <label key={k} className="flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={delivery[k]}
                  onChange={(e) => setDelivery((d) => ({ ...d, [k]: e.target.checked }))}
                />
                {LOCAL_DELIVERY_LABEL[k]}
                {k === "agencia" && (
                  <span className="text-xs text-zinc-500">
                    (el bot busca la agencia más cercana con el buscador de Servientrega)
                  </span>
                )}
              </label>
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {delivery.local && (
              <label className="block">
                <span className="label">Horas que se guarda un apartado</span>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={720}
                  value={delivery.horasApartado}
                  onChange={(e) =>
                    setDelivery((d) => ({ ...d, horasApartado: Number(e.target.value) || 0 }))
                  }
                />
                <span className="mt-1 block text-xs text-zinc-500">
                  Si no retira a tiempo, el pedido se cancela y el stock vuelve. 0 = no vence.
                </span>
              </label>
            )}
            {(delivery.domicilio || delivery.agencia) && (
              <>
                <label className="block">
                  <span className="label">Costo fijo del envío (opcional)</span>
                  <input
                    className="input"
                    inputMode="decimal"
                    placeholder="Vacío = lo confirmas después"
                    value={delivery.costoEnvio}
                    onChange={(e) => setDelivery((d) => ({ ...d, costoEnvio: e.target.value }))}
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className="label">Qué dice el bot sobre el costo del envío</span>
                  <input
                    className="input"
                    placeholder={DEFAULT_CHARGE_MESSAGE}
                    value={delivery.mensajeCargo}
                    disabled={Boolean(delivery.costoEnvio)}
                    onChange={(e) => setDelivery((d) => ({ ...d, mensajeCargo: e.target.value }))}
                  />
                  <span className="mt-1 block text-xs text-zinc-500">
                    El bot dirá: «{chargeText(delivery, store.currency)}»
                  </span>
                </label>
              </>
            )}
          </div>
        </fieldset>
      )}

      <ErrorText>{error}</ErrorText>
      {canEdit ? (
        <div className="flex items-center gap-3">
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Guardando…" : "Guardar tipo de tienda"}
          </button>
          {saved && (
            <span className="text-sm text-brand-700 dark:text-brand-400" role="status">
              Guardado ✓
            </span>
          )}
        </div>
      ) : (
        <p className="text-sm text-zinc-500">Solo el dueño o un administrador puede cambiarlo.</p>
      )}
    </form>
  );
}
