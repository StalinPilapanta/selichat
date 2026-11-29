"use client";
/** Comprobantes que envían las tiendas: aprobar (suma meses) o rechazar con motivo. */
import { FileText, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Payment = {
  id: string;
  tenantId: string;
  store: string;
  method: string;
  methodLabel: string;
  amount: number;
  months: number;
  reference: string;
  receiptUrl: string | null;
  status: "pendiente" | "aprobado" | "rechazado";
  rejectReason: string | null;
  coversUntil: string | null;
  createdAt: string;
  reviewedAt: string | null;
};
const TABS = [
  { key: "pendiente", label: "Por revisar" },
  { key: "aprobado", label: "Aprobados" },
  { key: "rechazado", label: "Rechazados" },
] as const;

const fmt = (d: string | null) =>
  d
    ? new Date(d).toLocaleString("es-EC", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

export default function AdminPayments() {
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("pendiente");
  const [list, setList] = useState<Payment[] | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setList(await api<Payment[]>(`/api/admin/payments?status=${tab}`));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [tab]);
  useEffect(() => {
    setList(null);
    load();
  }, [load]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Pagos</h1>
        <p className="text-sm text-zinc-500">
          Al aprobar, la tienda queda al día por los meses indicados (desde que termina su prueba o
          su último mes) y le llega un correo.
        </p>
      </div>
      <div className="flex gap-2">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className={`rounded-full px-3 py-1.5 text-sm ${
              tab === t.key
                ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
      {!list ? (
        <div className="flex items-center gap-2 text-sm text-zinc-500">
          <Loader2 className="size-4 animate-spin" /> Cargando…
        </div>
      ) : list.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-zinc-300 p-10 text-center text-sm text-zinc-500 dark:border-zinc-700">
          {tab === "pendiente" ? "No hay comprobantes por revisar." : "Todavía no hay pagos aquí."}
        </p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {list.map((p) => (
            <PaymentCard key={p.id} p={p} onDone={load} />
          ))}
        </div>
      )}
    </div>
  );
}

function PaymentCard({ p, onDone }: { p: Payment; onDone: () => Promise<void> }) {
  const [months, setMonths] = useState(p.months);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isImage = Boolean(p.receiptUrl && /\.(jpg|png|webp)$/i.test(p.receiptUrl));

  async function act(path: string, body: object) {
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/payments/${p.id}/${path}`, { method: "POST", body });
      await onDone();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <article className="flex gap-4 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <a
        href={p.receiptUrl ?? undefined}
        target="_blank"
        rel="noopener"
        className="grid size-28 shrink-0 place-items-center overflow-hidden rounded-xl bg-zinc-100 text-zinc-400 dark:bg-zinc-800"
      >
        {isImage ? (
          // biome-ignore lint/performance/noImgElement: comprobante subido por la tienda
          <img src={p.receiptUrl ?? ""} alt="Comprobante" className="size-full object-cover" />
        ) : p.receiptUrl ? (
          <span className="flex flex-col items-center gap-1 text-xs">
            <FileText className="size-6" /> Ver PDF
          </span>
        ) : (
          <span className="px-2 text-center text-xs">Sin archivo</span>
        )}
      </a>
      <div className="min-w-0 flex-1 space-y-1 text-sm">
        <p className="font-semibold">{p.store}</p>
        <p>
          <b>${p.amount.toFixed(2)}</b> · {p.methodLabel} ·{" "}
          {p.months === 1 ? "1 mes" : `${p.months} meses`}
        </p>
        {p.reference && <p className="text-zinc-500">Ref. {p.reference}</p>}
        <p className="text-xs text-zinc-500">Enviado {fmt(p.createdAt)}</p>
        {p.status === "aprobado" && p.coversUntil && (
          <p className="text-xs text-brand-700 dark:text-brand-300">
            Aprobado · cubre hasta {new Date(p.coversUntil).toLocaleDateString("es-EC")}
          </p>
        )}
        {p.status === "rechazado" && (
          <p className="text-xs text-red-600 dark:text-red-400">Rechazado: {p.rejectReason}</p>
        )}
        <ErrorText>{error}</ErrorText>
        {p.status === "pendiente" &&
          (rejecting ? (
            <div className="space-y-2 pt-2">
              <input
                className="input"
                placeholder="Motivo (lo ve la tienda)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={300}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-danger"
                  disabled={busy || !reason.trim()}
                  onClick={() => act("reject", { reason })}
                >
                  Rechazar
                </button>
                <button type="button" className="btn-quiet" onClick={() => setRejecting(false)}>
                  Cancelar
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <select
                className="input w-auto"
                value={months}
                onChange={(e) => setMonths(Number(e.target.value))}
                aria-label="Meses"
              >
                {[1, 2, 3, 6, 12].map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? "1 mes" : `${n} meses`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => act("approve", { months })}
              >
                Aprobar
              </button>
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={() => setRejecting(true)}
              >
                Rechazar
              </button>
            </div>
          ))}
      </div>
    </article>
  );
}
