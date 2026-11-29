"use client";
/** A dónde te pagan las tiendas: lo que configures aquí es lo que ven en «Plan y pago». */
import { PAYMENT_METHODS, type PaymentInstructions } from "@chatea/shared";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

function Field({
  label,
  value,
  onChange,
  placeholder = "",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="block text-sm">
      <span className="label">{label}</span>
      <input
        className="input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

export default function AdminCobro() {
  const [form, setForm] = useState<PaymentInstructions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api<PaymentInstructions>("/api/admin/payment-instructions")
      .then(setForm)
      .catch((e) => setError(errorMessage(e)));
  }, []);

  if (!form)
    return error ? (
      <ErrorText>{error}</ErrorText>
    ) : (
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <Loader2 className="size-4 animate-spin" /> Cargando…
      </div>
    );

  const set = <K extends "transferencia" | "deuna" | "payphone" | "dropi">(
    k: K,
    patch: Partial<PaymentInstructions[K]>,
  ) => setForm((f) => (f ? { ...f, [k]: { ...f[k], ...patch } } : f));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      setForm(
        await api<PaymentInstructions>("/api/admin/payment-instructions", {
          method: "PUT",
          body: form,
        }),
      );
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const t = form.transferencia;
  return (
    <form onSubmit={save} className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cómo te pagan</h1>
        <p className="text-sm text-zinc-500">
          Las tiendas ven los métodos activos en «Plan y pago», pagan y te envían el comprobante.
        </p>
      </div>

      <Method
        title={PAYMENT_METHODS.transferencia}
        enabled={t.enabled}
        onToggle={(v) => set("transferencia", { enabled: v })}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Banco"
            value={t.banco}
            placeholder="Banco Pichincha"
            onChange={(v) => set("transferencia", { banco: v })}
          />
          <Field
            label="Tipo de cuenta"
            value={t.tipoCuenta}
            placeholder="Ahorros"
            onChange={(v) => set("transferencia", { tipoCuenta: v })}
          />
          <Field
            label="Número de cuenta"
            value={t.numeroCuenta}
            onChange={(v) => set("transferencia", { numeroCuenta: v })}
          />
          <Field
            label="Titular"
            value={t.titular}
            onChange={(v) => set("transferencia", { titular: v })}
          />
          <Field
            label="Cédula / RUC"
            value={t.identificacion}
            onChange={(v) => set("transferencia", { identificacion: v })}
          />
        </div>
      </Method>

      <Method
        title={PAYMENT_METHODS.deuna}
        enabled={form.deuna.enabled}
        onToggle={(v) => set("deuna", { enabled: v })}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Número Deuna"
            value={form.deuna.numero}
            placeholder="09…"
            onChange={(v) => set("deuna", { numero: v })}
          />
          <Field
            label="A nombre de"
            value={form.deuna.titular}
            onChange={(v) => set("deuna", { titular: v })}
          />
        </div>
      </Method>

      <Method
        title={PAYMENT_METHODS.payphone}
        enabled={form.payphone.enabled}
        onToggle={(v) => set("payphone", { enabled: v })}
      >
        <Field
          label="Link de cobro de Payphone"
          value={form.payphone.link}
          placeholder="https://…"
          onChange={(v) => set("payphone", { link: v.trim() })}
        />
        <p className="text-xs text-zinc-500">
          Crea un link de cobro de $50 en tu Payphone Business y pégalo aquí.
        </p>
      </Method>

      <Method
        title={PAYMENT_METHODS.dropi}
        enabled={form.dropi.enabled}
        onToggle={(v) => set("dropi", { enabled: v })}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Tu wallet de Dropi (correo o usuario)"
            value={form.dropi.cuenta}
            onChange={(v) => set("dropi", { cuenta: v })}
          />
          <Field
            label="A nombre de"
            value={form.dropi.titular}
            onChange={(v) => set("dropi", { titular: v })}
          />
        </div>
        <p className="text-xs text-zinc-500">
          La tienda transfiere desde su wallet de Dropi a la tuya y sube la captura de la
          transferencia.
        </p>
      </Method>

      <section className="card space-y-2">
        <label className="block text-sm">
          <span className="label">Nota para las tiendas (opcional)</span>
          <textarea
            className="input min-h-20"
            maxLength={400}
            value={form.nota}
            placeholder="Ej.: Si tienes dudas, escríbenos al WhatsApp 09…"
            onChange={(e) => setForm({ ...form, nota: e.target.value })}
          />
        </label>
      </section>

      <ErrorText>{error}</ErrorText>
      <div className="flex items-center justify-end gap-3">
        {saved && <span className="text-sm text-brand-700 dark:text-brand-300">Guardado.</span>}
        <button type="submit" className="btn" disabled={busy}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
      </div>
    </form>
  );
}

function Method({
  title,
  enabled,
  onToggle,
  children,
}: {
  title: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <section className="card space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="font-medium">{title}</h2>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => onToggle(e.target.checked)} />
          Activo
        </label>
      </div>
      {enabled && children}
    </section>
  );
}
