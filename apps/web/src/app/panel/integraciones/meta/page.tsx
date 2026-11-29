"use client";
/**
 * Integraciones → Meta: cuando un chat que llegó por un anuncio de clic a WhatsApp termina en
 * venta, Selichat se lo cuenta a Meta. Apagado por defecto, con modo prueba antes del real.
 */
import { META_TRIGGERS, type MetaConversionsConfig, type MetaTrigger } from "@chatea/shared";
import { AlertTriangle, CheckCircle2, Megaphone, XCircle } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type NumberInfo = {
  id: string;
  name: string;
  displayPhone: string;
  status: string;
  datasetId: string | null;
};
type Recent = {
  orderId: string;
  ok: boolean;
  mode: string | null;
  message: string;
  createdAt: string;
  customer: string;
  total: string;
  currency: string;
};
type Info = {
  config: MetaConversionsConfig;
  numbers: NumberInfo[];
  recent: Recent[];
  totals: { sent: number; tests: number; errors: number };
};

export default function MetaPage() {
  const [info, setInfo] = useState<Info | null>(null);
  const [cfg, setCfg] = useState<MetaConversionsConfig | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState<string | null>(null);
  /** Números cuyo píxel ya existía en Meta: puede que otra herramienta reporte sus ventas. */
  const [preexisting, setPreexisting] = useState<string[]>([]);

  const load = useCallback(async () => {
    try {
      const i = await api<Info>("/api/meta-conversions");
      setInfo(i);
      setCfg(i.config);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function createPixel(n: NumberInfo) {
    setCreating(n.id);
    setError("");
    try {
      const r = await api<{ datasetId: string; existed: boolean }>(
        `/api/meta-conversions/numbers/${n.id}/pixel`,
        { method: "POST" },
      );
      if (r.existed) setPreexisting((p) => [...p, n.id]);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCreating(null);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!cfg) return;
    setBusy(true);
    setError("");
    setSaved("");
    try {
      const { activatedAt: _, ...body } = cfg;
      await api("/api/meta-conversions", { method: "PUT", body });
      setSaved(
        !cfg.enabled
          ? "Guardado. No se envía nada a Meta."
          : cfg.mode === "prueba"
            ? "Activado en modo prueba: revisa «Probar eventos» en Meta."
            : "Activado: las ventas se reportan a Meta.",
      );
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!info || !cfg) return <ErrorText>{error}</ErrorText>;
  const set = (patch: Partial<MetaConversionsConfig>) =>
    setCfg((c) => (c ? { ...c, ...patch } : c));
  const withPixel = info.numbers.filter((n) => n.datasetId);
  const live = info.config.enabled && info.config.mode === "real";

  return (
    <>
      <div className="mb-2 text-sm">
        <Link href="/panel/integraciones" className="text-zinc-500 hover:underline">
          ← Integraciones
        </Link>
      </div>
      <PageHeader
        icon={Megaphone}
        title="Meta: ventas de tus anuncios"
        description="Cuando un cliente llega por un anuncio de clic a WhatsApp y compra, Selichat se lo cuenta a Meta. Así tus campañas aprenden de ventas reales, no solo de conversaciones."
        actions={
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-medium ${
              live
                ? "bg-brand-100 text-brand-800 dark:bg-brand-900 dark:text-brand-200"
                : info.config.enabled
                  ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                  : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            {live ? "Activo" : info.config.enabled ? "En modo prueba" : "Apagado"}
          </span>
        }
      />

      <div className="space-y-6">
        <section className="card text-sm text-zinc-600 dark:text-zinc-300">
          <p>
            <b className="text-zinc-900 dark:text-zinc-100">No cambia tus campañas.</b> No toca
            presupuestos, públicos ni anuncios: solo le dice a Meta qué chats terminaron en venta.
            Tú decides si usas ese dato (por ejemplo, una campaña que optimice compras).
          </p>
        </section>

        {/* Paso 1: píxel de WhatsApp por número */}
        <section className="card space-y-3">
          <div>
            <h2 className="font-medium">1. Píxel de WhatsApp de cada número</h2>
            <p className="text-sm text-zinc-500">
              Meta guarda las ventas en un píxel propio de tu cuenta de WhatsApp. Lo crea Selichat
              con tu conexión; el token debe tener el permiso{" "}
              <code className="text-xs">whatsapp_business_manage_events</code>.
            </p>
          </div>
          {info.numbers.length === 0 ? (
            <p className="text-sm">
              Aún no conectas WhatsApp.{" "}
              <Link href="/panel/integraciones/whatsapp" className="text-brand-700 underline">
                Conéctalo primero
              </Link>
              .
            </p>
          ) : (
            <ul className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
              {info.numbers.map((n) => (
                <li key={n.id} className="space-y-2 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium">{n.name}</p>
                      <p className="text-xs text-zinc-500">{n.displayPhone || "Sin número"}</p>
                    </div>
                    {n.datasetId ? (
                      <span className="flex items-center gap-1 text-xs text-brand-700 dark:text-brand-300">
                        <CheckCircle2 className="size-4" /> Píxel listo · {n.datasetId}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        disabled={creating === n.id}
                        onClick={() => createPixel(n)}
                      >
                        {creating === n.id ? "Creando…" : "Crear píxel"}
                      </button>
                    )}
                  </div>
                  {preexisting.includes(n.id) && (
                    <div className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                      <AlertTriangle className="size-4 shrink-0" />
                      <span>
                        Este número ya tenía un píxel en Meta. Si otra herramienta (Whapicommerce,
                        Chatea Pro, etc.) ya reporta sus ventas, apágala allá o no actives esto
                        aquí: la misma venta llegaría dos veces.
                      </span>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Paso 2: configuración */}
        <form onSubmit={save} className="card space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-medium">2. Reportar ventas</h2>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={cfg.enabled}
                disabled={!withPixel.length && !cfg.enabled}
                onChange={(e) => set({ enabled: e.target.checked })}
              />
              Activar
            </label>
          </div>
          {!withPixel.length && (
            <p className="text-sm text-zinc-500">
              Crea el píxel de al menos un número para activar.
            </p>
          )}

          <fieldset className="space-y-2" disabled={!cfg.enabled}>
            <legend className="label">¿Cuándo cuenta como venta?</legend>
            {(Object.keys(META_TRIGGERS) as MetaTrigger[]).map((t) => (
              <label key={t} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="trigger"
                  className="mt-1"
                  checked={cfg.trigger === t}
                  onChange={() => set({ trigger: t })}
                />
                <span>{META_TRIGGERS[t]}</span>
              </label>
            ))}
          </fieldset>

          <fieldset className="space-y-3" disabled={!cfg.enabled}>
            <legend className="label">Modo</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                className="mt-1"
                checked={cfg.mode === "prueba"}
                onChange={() => set({ mode: "prueba" })}
              />
              <span>
                <b>Prueba</b>: las ventas se ven en Meta pero no cuentan para tus campañas.
              </span>
            </label>
            {cfg.mode === "prueba" && (
              <label className="ml-6 block text-sm">
                <span className="label">Código de prueba de Meta</span>
                <input
                  className="input"
                  placeholder="TEST12345"
                  value={cfg.testCode}
                  onChange={(e) => set({ testCode: e.target.value.trim() })}
                />
                <span className="mt-1 block text-xs text-zinc-500">
                  En el Administrador de eventos de Meta, abre tu píxel de WhatsApp → «Probar
                  eventos» y copia el código.
                </span>
              </label>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                className="mt-1"
                checked={cfg.mode === "real"}
                onChange={() => set({ mode: "real" })}
              />
              <span>
                <b>Real</b>: las ventas cuentan para los reportes y la optimización de tus campañas.
              </span>
            </label>
            {cfg.mode === "real" && (
              <label className="ml-6 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={cfg.confirmedNoDuplicates}
                  onChange={(e) => set({ confirmedNoDuplicates: e.target.checked })}
                />
                <span>
                  Confirmo que ninguna otra herramienta reporta a Meta las ventas de estos números
                  (si no, cada venta contaría dos veces).
                </span>
              </label>
            )}
          </fieldset>

          <details className="text-sm" open={Boolean(cfg.pageId)}>
            <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">
              Opcional: ventas sin anuncio rastreado
            </summary>
            <label className="mt-2 block">
              <span className="label">ID de tu página de Facebook</span>
              <input
                className="input"
                inputMode="numeric"
                placeholder="123456789012345"
                value={cfg.pageId}
                disabled={!cfg.enabled}
                onChange={(e) => set({ pageId: e.target.value.replace(/\D/g, "") })}
              />
              <span className="mt-1 block text-xs text-zinc-500">
                Si el chat no trae el identificador del anuncio, Selichat envía el teléfono del
                cliente cifrado y Meta intenta unirlo a un clic de los últimos 7 días. Sin este ID,
                esas ventas no se reportan.
              </span>
            </label>
          </details>

          <ErrorText>{error}</ErrorText>
          {saved && <p className="text-sm text-brand-700 dark:text-brand-300">{saved}</p>}
          <div className="flex justify-end">
            <button type="submit" className="btn" disabled={busy}>
              {busy ? "Guardando…" : "Guardar"}
            </button>
          </div>
          {info.config.enabled && info.config.activatedAt && (
            <p className="text-xs text-zinc-500">
              Activo desde {new Date(info.config.activatedAt).toLocaleString()}: solo se reportan
              pedidos creados desde entonces.
            </p>
          )}
        </form>

        {/* Historial */}
        <section className="card space-y-3">
          <h2 className="font-medium">Últimos 30 días</h2>
          <div className="grid grid-cols-3 gap-3 text-center">
            <Stat label="Ventas reportadas" value={info.totals.sent} />
            <Stat label="En prueba" value={info.totals.tests} />
            <Stat label="Con error" value={info.totals.errors} tone="error" />
          </div>
          {info.recent.length === 0 ? (
            <p className="text-sm text-zinc-500">Todavía no se ha reportado ninguna venta.</p>
          ) : (
            <ul className="divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
              {info.recent.map((r) => (
                <li key={`${r.orderId}-${r.createdAt}`} className="flex gap-2 py-2">
                  {r.ok ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-brand-600" />
                  ) : (
                    <XCircle className="mt-0.5 size-4 shrink-0 text-red-500" />
                  )}
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/panel/pedidos?pedido=${r.orderId}`}
                      className="font-medium hover:underline"
                    >
                      {r.customer || "Pedido"} · {r.currency} {Number(r.total).toFixed(2)}
                    </Link>
                    <p className="text-xs text-zinc-500">{r.message}</p>
                  </div>
                  <time className="shrink-0 text-xs text-zinc-500">
                    {new Date(r.createdAt).toLocaleDateString()}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "error" }) {
  return (
    <div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <p
        className={`text-2xl font-semibold ${tone === "error" && value > 0 ? "text-red-600" : ""}`}
      >
        {value}
      </p>
      <p className="text-xs text-zinc-500">{label}</p>
    </div>
  );
}
