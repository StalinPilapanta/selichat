"use client";
/** Plan y pago: estado de la prueba o del mes, a dónde pagar y envío del comprobante. */
import {
  BILLING_STATUS_LABEL,
  PAYMENT_METHODS,
  type PaymentInstructions,
  type PaymentMethod,
} from "@chatea/shared";
import { Check, Copy, CreditCard, FileUp, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AddonList } from "@/components/AddonOffer";
import { type BillingPayment, useBilling } from "@/components/BillingGate";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage, uploadFile } from "@/lib/api";

const fmtDate = (d: string | null) =>
  d
    ? new Date(d).toLocaleDateString("es-EC", { day: "numeric", month: "long", year: "numeric" })
    : "";
const MONTH_OPTIONS = [1, 3, 6, 12];
const methodName = (m: string) => PAYMENT_METHODS[m as PaymentMethod] ?? "Registrado por Selichat";

/** Datos de cada método que ve la tienda (solo los que el dueño de Selichat habilitó). */
function methodLines(m: PaymentMethod, i: PaymentInstructions): [string, string][] {
  if (m === "transferencia")
    return [
      ["Banco", i.transferencia.banco],
      ["Tipo de cuenta", i.transferencia.tipoCuenta],
      ["Número de cuenta", i.transferencia.numeroCuenta],
      ["Titular", i.transferencia.titular],
      ["Cédula / RUC", i.transferencia.identificacion],
    ];
  if (m === "deuna")
    return [
      ["Número Deuna", i.deuna.numero],
      ["A nombre de", i.deuna.titular],
    ];
  if (m === "dropi")
    return [
      ["Wallet de Dropi", i.dropi.cuenta],
      ["A nombre de", i.dropi.titular],
    ];
  return [];
}

export default function PlanPage() {
  const { info, reload } = useBilling();
  const methods = useMemo(
    () =>
      info
        ? (Object.keys(PAYMENT_METHODS) as PaymentMethod[]).filter(
            (m) => info.instructions[m].enabled,
          )
        : [],
    [info],
  );
  const [method, setMethod] = useState<PaymentMethod | "">("");
  const [months, setMonths] = useState(1);
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [receipt, setReceipt] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  useEffect(() => {
    if (!method && methods[0]) setMethod(methods[0]);
  }, [methods, method]);
  // Lo que se paga al mes: la mensualidad más los complementos que activó.
  const price = info?.monthlyTotal ?? info?.price;
  useEffect(() => {
    if (price) setAmount((price * months).toFixed(2));
  }, [price, months]);

  if (!info)
    return (
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <Loader2 className="size-4 animate-spin" /> Cargando…
      </div>
    );

  const pending = info.payments.find((p) => p.status === "pendiente");

  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setError("");
    try {
      setReceipt((await uploadFile(file)).url);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!method) return;
    setBusy(true);
    setError("");
    try {
      await api("/api/billing/payments", {
        method: "POST",
        body: { method, months, amount: Number(amount), reference, receiptUrl: receipt },
      });
      setSent(true);
      setReference("");
      setReceipt(null);
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const daysText = info.daysLeft === 1 ? "queda 1 día" : `quedan ${info.daysLeft} días`;
  return (
    <>
      <PageHeader
        icon={CreditCard}
        title="Plan y pago"
        description={`Selichat cuesta $${info.price.toFixed(0)} al mes por tienda. Los primeros ${info.trialDays} días son gratis.`}
      />
      <div className="space-y-6">
        <section className="card flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-medium tracking-wide text-zinc-500 uppercase">Estado</p>
            <p className="mt-1 text-lg font-semibold">
              {info.status === "prueba"
                ? `Prueba gratis · ${daysText}`
                : info.status === "activa"
                  ? `Al día hasta el ${fmtDate(info.paidUntil)}`
                  : BILLING_STATUS_LABEL[info.status]}
            </p>
            <p className="text-sm text-zinc-500">
              {info.status === "prueba"
                ? `Tu prueba termina el ${fmtDate(info.trialEndsAt)}. Si pagas antes, no pierdes los días que te quedan.`
                : info.status === "vencida"
                  ? "Tu prueba terminó. Sigue vendiendo desde WhatsApp: actualiza tu pago para continuar."
                  : info.status === "suspendida"
                    ? "Tu tienda está suspendida. Escríbenos o envía tu pago para reactivarla."
                    : info.status === "sin_cobro"
                      ? "Tu tienda no tiene cobro."
                      : "Gracias por tu pago."}
            </p>
          </div>
          <div className="text-right">
            <p className="text-3xl font-bold">${(info.monthlyTotal ?? info.price).toFixed(0)}</p>
            <p className="text-xs text-zinc-500">
              al mes
              {info.monthlyTotal > info.price &&
                ` · plan $${info.price.toFixed(0)} + complementos $${(info.monthlyTotal - info.price).toFixed(0)}`}
            </p>
          </div>
        </section>

        <AddonList />

        {pending && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100">
            <b>Comprobante en revisión</b> · {methodName(pending.method)} · $
            {pending.amount.toFixed(2)}. Te avisamos por correo apenas lo revisemos.
          </div>
        )}

        {info.status !== "sin_cobro" && (
          <section className="card space-y-4">
            <h2 className="font-medium">1. Paga por el medio que prefieras</h2>
            {methods.length === 0 ? (
              <p className="text-sm text-zinc-500">
                Escríbenos para coordinar tu pago; pronto verás aquí los datos para pagar.
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {methods.map((m) => (
                  <MethodCard key={m} method={m} instructions={info.instructions} />
                ))}
              </div>
            )}
            {info.instructions.nota && (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">{info.instructions.nota}</p>
            )}
          </section>
        )}

        {info.status !== "sin_cobro" && methods.length > 0 && (
          <form onSubmit={submit} className="card space-y-4">
            <h2 className="font-medium">2. Envíanos el comprobante</h2>
            {sent && !error && (
              <p className="rounded-lg bg-brand-50 p-3 text-sm text-brand-800 dark:bg-brand-950 dark:text-brand-200">
                ¡Listo! Recibimos tu comprobante. Lo revisamos y te avisamos por correo.
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="block text-sm">
                <span className="label">Pagaste por</span>
                <select
                  className="input"
                  value={method}
                  onChange={(e) => setMethod(e.target.value as PaymentMethod)}
                >
                  {methods.map((m) => (
                    <option key={m} value={m}>
                      {PAYMENT_METHODS[m]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="label">Meses</span>
                <select
                  className="input"
                  value={months}
                  onChange={(e) => setMonths(Number(e.target.value))}
                >
                  {MONTH_OPTIONS.map((m) => (
                    <option key={m} value={m}>
                      {m === 1 ? "1 mes" : `${m} meses`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="label">Monto pagado (USD)</span>
                <input
                  className="input"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
                  required
                />
              </label>
            </div>
            <label className="block text-sm">
              <span className="label">Número de referencia o comprobante</span>
              <input
                className="input"
                placeholder="Ej. 000123456"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                maxLength={120}
              />
            </label>
            <div className="text-sm">
              <span className="label">Foto o PDF del comprobante</span>
              <div className="flex flex-wrap items-center gap-3">
                <label className="btn-ghost cursor-pointer">
                  {uploading ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <FileUp className="size-4" />
                  )}
                  {receipt ? "Cambiar archivo" : "Subir comprobante"}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,application/pdf"
                    className="hidden"
                    onChange={pickFile}
                    disabled={uploading}
                  />
                </label>
                {receipt && (
                  <a
                    href={receipt}
                    target="_blank"
                    rel="noopener"
                    className="text-brand-700 underline dark:text-brand-300"
                  >
                    Ver comprobante subido
                  </a>
                )}
              </div>
            </div>
            <ErrorText>{error}</ErrorText>
            <div className="flex justify-end">
              <button
                type="submit"
                className="btn"
                disabled={busy || uploading || (!receipt && !reference.trim())}
              >
                {busy ? "Enviando…" : "Enviar comprobante"}
              </button>
            </div>
          </form>
        )}

        {info.payments.length > 0 && (
          <section className="card space-y-2">
            <h2 className="font-medium">Tus pagos</h2>
            <ul className="divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
              {info.payments.map((p) => (
                <PaymentRow key={p.id} p={p} />
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

function MethodCard({
  method,
  instructions,
}: {
  method: PaymentMethod;
  instructions: PaymentInstructions;
}) {
  const lines = methodLines(method, instructions).filter(([, v]) => v);
  return (
    <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <p className="font-medium">{PAYMENT_METHODS[method]}</p>
      {method === "payphone" ? (
        <a
          href={instructions.payphone.link}
          target="_blank"
          rel="noopener"
          className="btn mt-3 inline-flex"
        >
          Pagar con Payphone
        </a>
      ) : (
        <dl className="mt-2 space-y-1.5">
          {lines.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between gap-2 text-sm">
              <dt className="text-zinc-500">{k}</dt>
              <dd className="flex min-w-0 items-center gap-1 font-medium">
                <span className="truncate">{v}</span> <CopyButton value={v} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copiar"
      className="grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800"
      onClick={async () => {
        await navigator.clipboard.writeText(value).catch(() => null);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

const STATUS_STYLE: Record<BillingPayment["status"], string> = {
  pendiente: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  aprobado: "bg-brand-100 text-brand-800 dark:bg-brand-900 dark:text-brand-200",
  rechazado: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
};
const STATUS_TEXT: Record<BillingPayment["status"], string> = {
  pendiente: "En revisión",
  aprobado: "Aprobado",
  rechazado: "Rechazado",
};

function PaymentRow({ p }: { p: BillingPayment }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 py-2.5">
      <div>
        <p className="font-medium">
          ${p.amount.toFixed(2)} · {methodName(p.method)} ·{" "}
          {p.months === 1 ? "1 mes" : `${p.months} meses`}
        </p>
        <p className="text-xs text-zinc-500">
          {fmtDate(p.createdAt)}
          {p.reference ? ` · Ref. ${p.reference}` : ""}
          {p.status === "aprobado" && p.coversUntil
            ? ` · cubre hasta el ${fmtDate(p.coversUntil)}`
            : ""}
        </p>
        {p.status === "rechazado" && p.rejectReason && (
          <p className="text-xs text-red-600 dark:text-red-400">Motivo: {p.rejectReason}</p>
        )}
      </div>
      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[p.status]}`}>
        {STATUS_TEXT[p.status]}
      </span>
    </li>
  );
}
