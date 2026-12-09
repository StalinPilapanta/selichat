"use client";
/**
 * Stock de un producto (inventario propio): disponible, entradas de mercadería, ventas en el
 * local y el historial de movimientos (apartados del bot, liberados, ajustes).
 */
import { Boxes } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Movement = {
  id: string;
  delta: number;
  reason: string;
  balance: number;
  note: string;
  orderId: string | null;
  createdAt: string;
};

const REASON: Record<string, string> = {
  entrada: "Entrada de mercadería",
  apartado: "Apartado por un pedido",
  liberado: "Liberado (pedido cancelado o vencido)",
  ajuste: "Ajuste",
  venta_local: "Venta en el local",
};

const when = (d: string) =>
  new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "short" }).format(new Date(d));

export function StockPanel({ productId }: { productId: string }) {
  const [stock, setStock] = useState<number | null | undefined>(undefined);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ stock: number | null; movements: Movement[] }>(
        `/api/products/${productId}/stock`,
      );
      setStock(r.stock);
      setMovements(r.movements);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [productId]);
  useEffect(() => {
    load();
  }, [load]);

  async function send(body: object) {
    setBusy(true);
    setError("");
    try {
      await api(`/api/products/${productId}/stock`, { method: "POST", body });
      setQty("");
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const n = Math.floor(Number(qty));
  const valid = qty.trim() !== "" && Number.isFinite(n) && n >= 0;

  return (
    <section className="space-y-3 rounded-2xl border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-medium">
          <Boxes className="size-4" />
          Stock
        </h3>
        {stock === null ? (
          <span className="text-sm text-zinc-500">Sin control de stock</span>
        ) : stock !== undefined ? (
          <span
            className={`rounded-full px-2.5 py-0.5 text-sm font-semibold ${
              stock <= 0
                ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
                : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
            }`}
          >
            {stock <= 0 ? "Agotado" : `${stock} disponibles`}
          </span>
        ) : null}
      </div>
      <p className="text-xs text-zinc-500">
        «Disponibles» ya descuenta lo apartado por pedidos que el cliente aún no retira. El bot no
        vende más de lo disponible.
      </p>

      <div className="flex flex-wrap items-end gap-2">
        <label className="block w-28">
          <span className="label">Unidades</span>
          <input
            className="input"
            type="number"
            min={0}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
          />
        </label>
        {stock === null ? (
          <button
            type="button"
            className="btn"
            disabled={busy || !valid}
            onClick={() => send({ set: n, note: "Stock inicial" })}
          >
            Controlar stock
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn"
              disabled={busy || !valid || n === 0}
              onClick={() => send({ delta: n, reason: "entrada" })}
            >
              + Entrada
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || !valid || n === 0}
              onClick={() => send({ delta: -n, reason: "venta_local" })}
            >
              − Venta en el local
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={busy || !valid}
              onClick={() => send({ set: n, reason: "ajuste" })}
            >
              Ajustar a este número
            </button>
            <button
              type="button"
              className="btn-ghost text-xs text-zinc-500"
              disabled={busy}
              onClick={() => {
                if (confirm("¿Dejar de controlar el stock de este producto?")) send({ set: null });
              }}
            >
              No controlar
            </button>
          </>
        )}
      </div>
      <ErrorText>{error}</ErrorText>

      {movements.length > 0 && (
        <ol className="max-h-56 space-y-1 overflow-y-auto border-t border-zinc-200 pt-2 text-xs dark:border-zinc-800">
          {movements.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-2">
              <span className="text-zinc-500">
                {when(m.createdAt)} · {REASON[m.reason] ?? m.reason}
                {m.note ? ` · ${m.note}` : ""}
              </span>
              <span className="shrink-0 tabular-nums">
                <b className={m.delta < 0 ? "text-red-600" : "text-emerald-600"}>
                  {m.delta > 0 ? `+${m.delta}` : m.delta}
                </b>{" "}
                → {m.balance}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
