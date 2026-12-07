"use client";
/**
 * Selección de transportadora como en Dropi: Con/Sin recaudo, cada transportadora con su precio
 * (las que no pueden, en gris con el motivo) y el resumen de la orden con la ganancia.
 *
 * Cotiza solo cuando el pedido tiene lo necesario (ciudad, entrega y productos) y vuelve a
 * cotizar si cambia algo. Deja elegida la que corresponde —la del pedido si sigue disponible,
 * si no la más barata— para que el asesor solo confirme.
 */
import { AlertTriangle, RefreshCw, TrendingUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

export type QuoteResult = {
  available: boolean;
  message?: string;
  agencia: boolean;
  options: { carrier: string; cost: number | null; error: string; excluded: boolean }[];
  recommended: string | null;
  summary?: {
    lines: { name: string; quantity: number; total: number }[];
    total: number;
    currency: string;
    supplierCost: number | null;
    warnings: string[];
  };
};

/** Color e iniciales de cada transportadora (sin logos de terceros). */
const BADGES: Record<string, string> = {
  SERVIENTREGA: "bg-emerald-600 text-white",
  URBANO: "bg-red-600 text-white",
  LAARCOURIER: "bg-yellow-300 text-zinc-900",
  LAAR: "bg-yellow-300 text-zinc-900",
  GINTRACOM: "bg-zinc-800 text-white",
  VELOCES: "bg-pink-600 text-white",
  TRAMACO: "bg-sky-600 text-white",
};
const badgeOf = (c: string) =>
  Object.entries(BADGES).find(([k]) => c.includes(k))?.[1] ??
  "bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-100";
const pretty = (c: string) => c.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase());
const initials = (c: string) =>
  c
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
const money = (n: number | null | undefined) =>
  n == null ? "—" : `$ ${n.toFixed(2).replace(".", ",")}`;

const RATES = [
  ["CON RECAUDO", "Con Recaudo", "El cliente paga al recibir"],
  ["SIN RECAUDO", "Sin Recaudo", "Ya pagado"],
] as const;

export function CarrierSelector({
  ready,
  agencia,
  carrier,
  onCarrier,
  rateType,
  onRateType,
  body,
  stamp,
}: {
  /** El pedido tiene ciudad, entrega y productos: se puede cotizar. */
  ready: boolean;
  agencia: boolean;
  carrier: string | null;
  onCarrier: (c: string | null) => void;
  rateType: string;
  onRateType: (r: string) => void;
  /** Datos del pedido como los espera /api/orders/quote. */
  body: () => object;
  /** Cambia cuando cambia algo que se cotiza. */
  stamp: string;
}) {
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const bodyRef = useRef(body);
  bodyRef.current = body;

  async function run() {
    const n = ++seq.current;
    setBusy(true);
    setError("");
    try {
      const q = await api<QuoteResult>("/api/orders/quote", {
        method: "POST",
        body: bodyRef.current(),
      });
      if (n === seq.current) setQuote(q);
    } catch (e) {
      if (n === seq.current) {
        setQuote(null);
        setError(errorMessage(e));
      }
    } finally {
      if (n === seq.current) setBusy(false);
    }
  }

  // Cotiza solo (con una pausa para no cotizar a cada tecla) cuando cambia el pedido.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stamp` resume lo que se cotiza
  useEffect(() => {
    if (!ready) {
      seq.current++;
      setQuote(null);
      setBusy(false);
      return;
    }
    const t = setTimeout(run, 600);
    return () => clearTimeout(t);
  }, [stamp, ready]);

  const selectable = (c: string | null) =>
    Boolean(c && quote?.options.some((o) => o.carrier === c && o.cost != null));
  // Deja elegida la del pedido si sigue disponible; si no, la recomendada (la más barata).
  // biome-ignore lint/correctness/useExhaustiveDependencies: solo al llegar una cotización
  useEffect(() => {
    if (!quote?.available || agencia) return;
    if (!selectable(carrier) && quote.recommended) onCarrier(quote.recommended);
  }, [quote]);

  const chosen = agencia
    ? quote?.options.find((o) => o.carrier.includes("SERVIENTREGA"))
    : quote?.options.find((o) => o.carrier === carrier);
  const s = quote?.summary;
  const shipping = chosen?.cost ?? null;
  const profit =
    s && s.supplierCost != null && shipping != null ? s.total - s.supplierCost - shipping : null;

  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Seleccione una transportadora</h3>
        <button
          type="button"
          className="btn-ghost btn-sm"
          disabled={!ready || busy}
          onClick={run}
          title={ready ? "Volver a cotizar" : "Completa ciudad, entrega y productos para cotizar"}
        >
          <RefreshCw className={`size-4${busy ? " animate-spin" : ""}`} />
          {busy ? "Cotizando…" : "Cotizar"}
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Cobro">
            {RATES.map(([k, label, hint]) => (
              <label
                key={k}
                className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
                  rateType === k
                    ? "border-brand-500 bg-brand-50 dark:bg-brand-950/30"
                    : "border-zinc-200 dark:border-zinc-800"
                }`}
              >
                <input
                  type="radio"
                  name="rateType"
                  aria-label={label}
                  className="accent-brand-600"
                  checked={rateType === k}
                  onChange={() => onRateType(k)}
                />
                <span>
                  <span className="block font-medium">{label}</span>
                  <span className="block text-xs text-zinc-500">{hint}</span>
                </span>
              </label>
            ))}
          </div>

          {!ready && (
            <p className="rounded-lg bg-zinc-50 p-3 text-xs text-zinc-500 dark:bg-zinc-900">
              Completa ciudad, {agencia ? "agencia" : "dirección"} y productos para ver las
              transportadoras.
            </p>
          )}
          {ready && busy && !quote && (
            <p className="p-3 text-xs text-zinc-500">Consultando precios en Dropi…</p>
          )}
          {quote && !quote.available && (
            <p className="text-xs text-amber-700 dark:text-amber-400">{quote.message}</p>
          )}
          {quote?.available && quote.message && (
            <p className="text-xs text-red-600">{quote.message}</p>
          )}
          {quote?.available && !quote.message && quote.options.length === 0 && (
            <p className="text-xs text-zinc-500">
              Dropi no devolvió transportadoras para este envío.
            </p>
          )}
          {quote?.available && quote.options.length > 0 && (
            <ul className={`space-y-2${busy ? " opacity-60" : ""}`}>
              {quote.options.map((o) => {
                const can = o.cost != null && (!agencia || o.carrier.includes("SERVIENTREGA"));
                const isChosen = agencia
                  ? o.carrier.includes("SERVIENTREGA")
                  : carrier === o.carrier;
                return (
                  <li key={o.carrier}>
                    <label
                      className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 ${
                        !can
                          ? "cursor-not-allowed border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900"
                          : isChosen
                            ? "cursor-pointer border-brand-500 bg-brand-50 ring-1 ring-brand-500 dark:bg-brand-950/30"
                            : "cursor-pointer border-zinc-200 hover:border-zinc-300 dark:border-zinc-800"
                      }`}
                    >
                      <input
                        type="radio"
                        name="carrier"
                        aria-label={`${pretty(o.carrier)}${o.cost != null ? ` ${money(o.cost)}` : " (no disponible)"}`}
                        className="accent-brand-600"
                        disabled={!can || agencia}
                        checked={isChosen}
                        onChange={() => onCarrier(o.carrier)}
                      />
                      <span
                        className={`grid size-8 shrink-0 place-items-center rounded-full text-[10px] font-bold ${badgeOf(o.carrier)}${can ? "" : " opacity-60"}`}
                        aria-hidden
                      >
                        {initials(o.carrier)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium">
                          {pretty(o.carrier)}
                          {o.carrier === quote.recommended && !agencia && (
                            <span className="ml-1 text-xs font-normal text-brand-700 dark:text-brand-400">
                              · más barata
                            </span>
                          )}
                          {agencia && o.carrier.includes("SERVIENTREGA") && (
                            <span className="ml-1 text-xs font-normal text-zinc-500">
                              · retiro en agencia
                            </span>
                          )}
                        </span>
                        {o.excluded && (
                          <span className="block text-xs text-zinc-400">
                            Desmarcada en Integraciones (no se elige sola)
                          </span>
                        )}
                        {o.error && (
                          <span className="block break-words text-xs text-zinc-500">{o.error}</span>
                        )}
                      </span>
                      {o.cost != null && (
                        <span className="text-sm font-semibold tabular-nums">{money(o.cost)}</span>
                      )}
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          <ErrorText>{error}</ErrorText>
        </div>

        <div className="space-y-2">
          <h4 className="text-sm font-semibold">Resumen de la orden</h4>
          <div className="rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-900">
            <div className="flex justify-between border-b border-zinc-200 pb-1 text-xs font-medium text-zinc-500 dark:border-zinc-700">
              <span>Producto</span>
              <span>Precio de venta</span>
            </div>
            {s ? (
              s.lines.map((l) => (
                <div key={`${l.name}-${l.quantity}`} className="flex justify-between gap-2 pt-1.5">
                  <span className="min-w-0">
                    {l.name} <b>({l.quantity})</b>
                  </span>
                  <span className="tabular-nums">{money(l.total)}</span>
                </div>
              ))
            ) : (
              <p className="pt-1.5 text-xs text-zinc-500">Se muestra al cotizar.</p>
            )}
          </div>
          {s && (
            <dl className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
              <div className="flex justify-between py-1.5 font-semibold">
                <dt>{rateType === "CON RECAUDO" ? "Total a recaudar:" : "Total (ya pagado):"}</dt>
                <dd className="tabular-nums">{money(s.total)}</dd>
              </div>
              <div className="flex justify-between py-1.5">
                <dt>Precio proveedor:</dt>
                <dd className="tabular-nums">{money(s.supplierCost)}</dd>
              </div>
              <div className="flex justify-between py-1.5">
                <dt>
                  Precio de envío
                  {chosen ? ` (${pretty(chosen.carrier)})` : ""}:
                </dt>
                <dd className="tabular-nums">{money(shipping)}</dd>
              </div>
              <div className="flex items-center justify-between py-2 font-semibold text-brand-700 dark:text-brand-400">
                <dt>Ganancias</dt>
                <dd className="flex items-center gap-1 tabular-nums">
                  <TrendingUp className="size-4" />
                  {money(profit)}
                </dd>
              </div>
            </dl>
          )}
          {s && s.supplierCost == null && quote?.available && (
            <p className="text-xs text-zinc-500">
              Dropi no dio el costo de proveedor: la ganancia no se puede calcular.
            </p>
          )}
          {s?.warnings.map((w) => (
            <p
              key={w}
              className="flex gap-1 rounded-md bg-amber-50 p-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
            >
              <AlertTriangle className="size-4 shrink-0" />
              {w}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}
