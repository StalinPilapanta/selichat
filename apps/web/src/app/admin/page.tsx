"use client";
/** Resumen del dueño de Selichat: métricas, todas las tiendas y acciones por tienda. */
import {
  ADDON_KEYS,
  ADDONS,
  type AddonKey,
  BILLING_STATUS_LABEL,
  type BillingStatus,
  PAYMENT_METHODS,
  type PaymentMethod,
} from "@chatea/shared";
import { Bot, Loader2, MessageCircle, Search, Trash2, Truck, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Store = {
  id: string;
  name: string;
  createdAt: string;
  owner: { name: string; email: string; phone: string | null } | null;
  teamSize: number;
  price: number;
  notes: string;
  suspended: boolean;
  exempt: boolean;
  pendingPayments: number;
  status: BillingStatus;
  blocked: boolean;
  daysLeft: number;
  endsAt: string | null;
  trialEndsAt: string;
  paidUntil: string | null;
  whatsapp: boolean;
  dropi: boolean;
  ai: boolean;
  orders30d: number;
  sales30d: number;
  profit30d: number;
  lastActivity: string | null;
  addons: Record<
    AddonKey,
    { active: boolean; included: boolean; purchased: boolean; price: number }
  >;
  monthlyTotal: number;
};

/** Un complemento de la tienda: activado o no y su precio para ella. */
function AddonRow({
  addon,
  state,
  busy,
  onSave,
}: {
  addon: AddonKey;
  state: Store["addons"][AddonKey];
  busy: boolean;
  onSave: (active: boolean, price: number | null) => void;
}) {
  const base = ADDONS[addon].price;
  const [price, setPrice] = useState(state.price === base ? "" : String(state.price));
  const priceValue = price.trim() === "" ? null : Number(price);
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
      <label className="flex flex-1 items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={state.purchased}
          disabled={busy}
          onChange={(e) => onSave(e.target.checked, priceValue)}
        />
        {ADDONS[addon].name}
        {state.included && <span className="text-xs text-sky-700">· incluido ahora</span>}
      </label>
      <input
        className="input w-20 py-1 text-xs"
        inputMode="decimal"
        placeholder={`$${base}`}
        aria-label={`Precio de ${ADDONS[addon].name}`}
        value={price}
        onChange={(e) => setPrice(e.target.value.replace(/[^\d.]/g, ""))}
      />
      <button
        type="button"
        className="btn-ghost py-1 text-xs"
        disabled={busy}
        onClick={() => onSave(state.purchased, priceValue)}
      >
        Guardar precio
      </button>
    </li>
  );
}
type Overview = {
  metrics: {
    total: number;
    prueba: number;
    activa: number;
    vencida: number;
    suspendida: number;
    sinCobro: number;
    mrr: number;
    cobradoMes: number;
    nuevas7d: number;
    nuevas30d: number;
    pruebasPorVencer: number;
    pagosPendientes: number;
  };
  stores: Store[];
};

const fmtDate = (d: string | null) =>
  d
    ? new Date(d).toLocaleDateString("es-EC", { day: "2-digit", month: "short", year: "numeric" })
    : "—";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const money = (n: number) => `$${n.toLocaleString("es-EC", { maximumFractionDigits: 0 })}`;
const ago = (d: string | null) => {
  if (!d) return "Sin actividad";
  const days = Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000);
  return days <= 0 ? "Hoy" : days === 1 ? "Ayer" : `Hace ${days} días`;
};

const STATUS_STYLE: Record<BillingStatus, string> = {
  prueba: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  activa: "bg-brand-100 text-brand-800 dark:bg-brand-900 dark:text-brand-200",
  vencida: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  suspendida: "bg-zinc-200 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200",
  sin_cobro: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200",
};
const FILTERS: (BillingStatus | "todas")[] = [
  "todas",
  "prueba",
  "activa",
  "vencida",
  "suspendida",
  "sin_cobro",
];

export default function AdminHome() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<BillingStatus | "todas">("todas");
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Overview>("/api/admin/overview"));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const stores = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.stores ?? []).filter(
      (s) =>
        (filter === "todas" || s.status === filter) &&
        (!term ||
          [s.name, s.owner?.name, s.owner?.email, s.owner?.phone]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term))),
    );
  }, [data, filter, q]);

  if (!data)
    return error ? (
      <ErrorText>{error}</ErrorText>
    ) : (
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <Loader2 className="size-4 animate-spin" /> Cargando…
      </div>
    );
  const m = data.metrics;
  const open = data.stores.find((s) => s.id === openId) ?? null;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Resumen</h1>
        <p className="text-sm text-zinc-500">Todas las tiendas de Selichat y su estado de pago.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric
          label="Tiendas"
          value={m.total}
          hint={`${m.nuevas7d} nuevas esta semana · ${m.nuevas30d} en 30 días`}
        />
        <Metric
          label="Pagando (al día)"
          value={m.activa}
          hint={`Ingreso mensual ${money(m.mrr)}`}
          tone="brand"
        />
        <Metric
          label="En prueba"
          value={m.prueba}
          hint={
            m.pruebasPorVencer
              ? `${m.pruebasPorVencer} vencen en 3 días o menos`
              : "Ninguna por vencer"
          }
          tone="sky"
        />
        <Metric
          label="Vencidas"
          value={m.vencida}
          hint={`${m.suspendida} suspendidas · ${m.sinCobro} sin cobro`}
          tone={m.vencida ? "red" : undefined}
        />
        <Metric
          label="Ingreso mensual (MRR)"
          value={money(m.mrr)}
          hint="Tiendas al día × su precio"
        />
        <Metric
          label="Cobrado este mes"
          value={money(m.cobradoMes)}
          hint="Pagos aprobados desde el día 1"
        />
        <Link href="/admin/pagos" className="contents">
          <Metric
            label="Pagos por revisar"
            value={m.pagosPendientes}
            hint={m.pagosPendientes ? "Ver comprobantes →" : "Nada pendiente"}
            tone={m.pagosPendientes ? "amber" : undefined}
          />
        </Link>
        <Metric
          label="Conversión de prueba"
          value={
            m.activa + m.vencida > 0
              ? `${Math.round((m.activa / (m.activa + m.vencida)) * 100)}%`
              : "—"
          }
          hint="Al día ÷ (al día + vencidas)"
        />
      </div>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-2 text-lg font-semibold">Tiendas</h2>
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`rounded-full px-3 py-1 text-xs font-medium ${
                filter === f
                  ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                  : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {f === "todas" ? `Todas (${data.stores.length})` : BILLING_STATUS_LABEL[f]}
            </button>
          ))}
          <label className="relative ml-auto">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-400" />
            <input
              className="input w-64 pl-9"
              placeholder="Tienda, dueño, correo o teléfono"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-zinc-200 dark:border-zinc-800">
          <table className="w-full min-w-[960px] text-sm">
            <thead className="bg-zinc-50 text-left text-xs text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th className="px-4 py-3 font-medium">Dueño y tienda</th>
                <th className="px-4 py-3 font-medium">Registro</th>
                <th className="px-4 py-3 font-medium">Estado de pago</th>
                <th className="px-4 py-3 font-medium">Conectado</th>
                <th className="px-4 py-3 font-medium">Ventas 30 d</th>
                <th className="px-4 py-3 font-medium">Actividad</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {stores.map((s) => (
                <tr key={s.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/60">
                  <td className="px-4 py-3">
                    <p className="font-medium">{s.owner?.email ?? "Sin dueño"}</p>
                    {s.owner?.phone ? (
                      <a
                        href={`https://wa.me/${s.owner.phone.replace(/\D/g, "")}`}
                        target="_blank"
                        rel="noopener"
                        className="block text-xs text-brand-700 hover:underline dark:text-brand-300"
                      >
                        {s.owner.phone}
                      </a>
                    ) : (
                      <p className="text-xs text-zinc-400">Sin teléfono</p>
                    )}
                    <p className="mt-0.5 text-xs text-zinc-500">
                      {s.name}
                      {s.owner?.name ? ` · ${s.owner.name}` : ""}
                    </p>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-zinc-600 dark:text-zinc-300">
                    {fmtDate(s.createdAt)}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[s.status]}`}
                    >
                      {BILLING_STATUS_LABEL[s.status]}
                    </span>
                    <p className="mt-1 text-xs text-zinc-500">
                      {s.status === "prueba"
                        ? `${s.daysLeft} ${s.daysLeft === 1 ? "día" : "días"} de prueba`
                        : s.status === "activa"
                          ? `Hasta ${fmtDate(s.paidUntil)}`
                          : s.status === "vencida"
                            ? `Venció ${fmtDate(s.paidUntil ?? s.trialEndsAt)}`
                            : ""}
                      {s.pendingPayments > 0 && (
                        <span className="ml-1 font-medium text-amber-600">
                          · {s.pendingPayments} por revisar
                        </span>
                      )}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex gap-1.5">
                      <Conn on={s.whatsapp} icon={MessageCircle} label="WhatsApp" />
                      <Conn on={s.dropi} icon={Truck} label="Dropi" />
                      <Conn on={s.ai} icon={Bot} label="IA propia" />
                    </div>
                  </td>
                  <td className="px-4 py-3 tabular-nums">
                    <div className="font-medium">{money(s.sales30d)}</div>
                    <div className="text-xs text-zinc-500">
                      {plural(s.orders30d, "pedido", "pedidos")}
                      {s.profit30d !== 0 && (
                        <span className="text-emerald-700 dark:text-emerald-400">
                          {" "}
                          · gana {money(s.profit30d)}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs text-zinc-500">{ago(s.lastActivity)}</td>
                  <td className="px-4 py-3 text-right">
                    <button type="button" className="btn-ghost" onClick={() => setOpenId(s.id)}>
                      Gestionar
                    </button>
                  </td>
                </tr>
              ))}
              {stores.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-sm text-zinc-500">
                    No hay tiendas con ese filtro.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <OrphanAccounts />

      {open && <StorePanel store={open} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: number | string;
  hint?: string;
  tone?: "brand" | "sky" | "red" | "amber";
}) {
  const color =
    tone === "brand"
      ? "text-brand-700 dark:text-brand-300"
      : tone === "sky"
        ? "text-sky-700 dark:text-sky-300"
        : tone === "red"
          ? "text-red-600 dark:text-red-400"
          : tone === "amber"
            ? "text-amber-600 dark:text-amber-400"
            : "";
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${color}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-zinc-500">{hint}</p>}
    </div>
  );
}

function Conn({ on, icon: Icon, label }: { on: boolean; icon: typeof Bot; label: string }) {
  return (
    <span
      title={`${label}: ${on ? "conectado" : "sin conectar"}`}
      className={`grid size-7 place-items-center rounded-lg ${
        on
          ? "bg-brand-100 text-brand-700 dark:bg-brand-900 dark:text-brand-300"
          : "bg-zinc-100 text-zinc-300 dark:bg-zinc-800 dark:text-zinc-600"
      }`}
    >
      <Icon className="size-4" />
    </span>
  );
}

/** Acciones sobre una tienda: extender prueba, registrar pago, suspender, sin cobro, precio y notas. */
function StorePanel({
  store,
  onClose,
  onChanged,
}: {
  store: Store;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [days, setDays] = useState(7);
  const [pay, setPay] = useState({
    method: "transferencia" as PaymentMethod | "manual",
    months: 1,
    amount: String(store.price),
    reference: "",
  });
  const [price, setPrice] = useState(String(store.price));
  const [notes, setNotes] = useState(store.notes);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      await fn();
      setMsg(label);
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const patch = (body: object) => api(`/api/admin/stores/${store.id}`, { method: "PATCH", body });

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="Cerrar"
        className="absolute inset-0 cursor-default bg-black/40"
        onClick={onClose}
      />
      <aside className="relative h-full w-full max-w-md overflow-y-auto bg-white p-6 shadow-2xl dark:bg-zinc-950">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">{store.name}</h2>
            <p className="text-xs text-zinc-500">
              Registrada el {fmtDate(store.createdAt)} · {store.teamSize}{" "}
              {store.teamSize === 1 ? "usuario" : "usuarios"}
            </p>
            <span
              className={`mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLE[store.status]}`}
            >
              {BILLING_STATUS_LABEL[store.status]}
              {store.status === "prueba" && ` · ${store.daysLeft} días`}
              {store.status === "activa" && ` · hasta ${fmtDate(store.paidUntil)}`}
            </span>
          </div>
          <button
            type="button"
            aria-label="Cerrar"
            onClick={onClose}
            className="rounded-lg p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="size-5" />
          </button>
        </div>

        {msg && (
          <p className="mt-4 rounded-lg bg-brand-50 p-2.5 text-sm text-brand-800 dark:bg-brand-950 dark:text-brand-200">
            {msg}
          </p>
        )}
        <div className="mt-2">
          <ErrorText>{error}</ErrorText>
        </div>

        <MonthlySales storeId={store.id} />

        <Section title="Extender la prueba">
          <div className="flex gap-2">
            <select
              className="input"
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {[3, 7, 14, 30].map((d) => (
                <option key={d} value={d}>
                  +{d} días
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn shrink-0"
              disabled={busy}
              onClick={() =>
                run(`Prueba extendida ${days} días.`, () => patch({ action: "extend_trial", days }))
              }
            >
              Extender
            </button>
          </div>
        </Section>

        <Section title="Registrar un pago">
          <p className="text-xs text-zinc-500">
            Para pagos que te llegaron sin comprobante en Selichat. Queda aprobado al instante.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <select
              className="input col-span-2"
              value={pay.method}
              onChange={(e) => setPay({ ...pay, method: e.target.value as PaymentMethod })}
            >
              {(Object.keys(PAYMENT_METHODS) as PaymentMethod[]).map((k) => (
                <option key={k} value={k}>
                  {PAYMENT_METHODS[k]}
                </option>
              ))}
              <option value="manual">Otro</option>
            </select>
            <select
              className="input"
              value={pay.months}
              onChange={(e) => {
                const months = Number(e.target.value);
                setPay({ ...pay, months, amount: String(store.price * months) });
              }}
            >
              {[1, 2, 3, 6, 12].map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1 mes" : `${n} meses`}
                </option>
              ))}
            </select>
            <input
              className="input"
              inputMode="decimal"
              value={pay.amount}
              onChange={(e) => setPay({ ...pay, amount: e.target.value.replace(/[^\d.]/g, "") })}
              aria-label="Monto"
            />
            <input
              className="input col-span-2"
              placeholder="Referencia (opcional)"
              value={pay.reference}
              onChange={(e) => setPay({ ...pay, reference: e.target.value })}
            />
          </div>
          <button
            type="button"
            className="btn w-full"
            disabled={busy || !pay.amount}
            onClick={() =>
              run("Pago registrado.", () =>
                api(`/api/admin/stores/${store.id}/payments`, {
                  method: "POST",
                  body: { ...pay, amount: Number(pay.amount) },
                }),
              )
            }
          >
            Registrar pago
          </button>
        </Section>

        <Section title="Estado de la tienda">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={store.suspended}
              disabled={busy}
              onChange={(e) =>
                run(e.target.checked ? "Tienda suspendida." : "Tienda reactivada.", () =>
                  patch({ action: "suspend", value: e.target.checked }),
                )
              }
            />
            <span>
              <b>Suspendida</b>: solo ve Inicio, configuración y pago; la IA no responde.
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={store.exempt}
              disabled={busy}
              onChange={(e) =>
                run(e.target.checked ? "Tienda sin cobro." : "La tienda vuelve a pagar.", () =>
                  patch({ action: "exempt", value: e.target.checked }),
                )
              }
            />
            <span>
              <b>Sin cobro</b>: para tus tiendas, demos o aliados. Nunca se bloquea.
            </span>
          </label>
        </Section>

        <Section title="Precio mensual (USD)">
          <div className="flex gap-2">
            <input
              className="input"
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value.replace(/[^\d.]/g, ""))}
            />
            <button
              type="button"
              className="btn-ghost shrink-0"
              disabled={busy || !price}
              onClick={() =>
                run("Precio actualizado.", () => patch({ action: "price", price: Number(price) }))
              }
            >
              Guardar
            </button>
          </div>
          <p className="text-xs text-zinc-500">
            Total con complementos: <b>{money(store.monthlyTotal)}</b> al mes.
          </p>
        </Section>

        <Section title="Complementos">
          <p className="text-xs text-zinc-500">
            En la prueba vienen todos incluidos; sin cobro, solo los marcados. Precio vacío = el
            precio base.
          </p>
          <ul className="space-y-2">
            {ADDON_KEYS.map((k) => (
              <AddonRow
                key={k}
                addon={k}
                state={store.addons[k]}
                busy={busy}
                onSave={(active, p) =>
                  run(`${ADDONS[k].name}: ${active ? "activado" : "quitado"}.`, () =>
                    patch({ action: "addon", addon: k, active, price: p }),
                  )
                }
              />
            ))}
          </ul>
        </Section>

        <Section title="Notas internas">
          <textarea
            className="input min-h-24"
            value={notes}
            maxLength={1000}
            placeholder="Solo las ves tú."
            onChange={(e) => setNotes(e.target.value)}
          />
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            onClick={() => run("Notas guardadas.", () => patch({ action: "notes", notes }))}
          >
            Guardar notas
          </button>
        </Section>

        <DeleteStore
          store={store}
          onDeleted={async () => {
            onClose();
            await onChanged();
          }}
        />
      </aside>
    </div>
  );
}

type MonthRow = {
  month: string;
  orders: number;
  sales: number;
  profit: number;
  profitMissing: number;
  delivered: number;
  deliveredSales: number;
  deliveredProfit: number;
  returned: number;
  cancelled: number;
};
type SalesByMonth = {
  months: MonthRow[];
  totals: {
    orders: number;
    sales: number;
    profit: number;
    delivered: number;
    deliveredSales: number;
    deliveredProfit: number;
  };
};

const money2 = (n: number) =>
  `$${n.toLocaleString("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** «2026-12» → «dic 2026». */
const monthLabel = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y ?? 2000, (mo ?? 1) - 1, 15)).toLocaleDateString("es-EC", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
};

/**
 * Ventas y ganancias de la tienda por mes (por la fecha del pedido). Vendido = lo no cancelado;
 * entregado = lo que ya llegó al cliente. La ganancia es total − proveedor − envío de los
 * pedidos que tienen los dos costos.
 */
function MonthlySales({ storeId }: { storeId: string }) {
  const [months, setMonths] = useState(6);
  const [data, setData] = useState<SalesByMonth | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setData(null);
    setError("");
    api<SalesByMonth>(`/api/admin/stores/${storeId}/sales?months=${months}`)
      .then((d) => live && setData(d))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [storeId, months]);
  const missing = data?.months.reduce((a, m) => a + m.profitMissing, 0) ?? 0;

  return (
    <Section title="Ventas y ganancias por mes">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-500">Por la fecha en que se hizo el pedido.</p>
        <select
          className="input w-auto py-1 text-xs"
          value={months}
          onChange={(e) => setMonths(Number(e.target.value))}
          aria-label="Meses a mostrar"
        >
          {[3, 6, 12, 24].map((m) => (
            <option key={m} value={m}>
              Últimos {m} meses
            </option>
          ))}
        </select>
      </div>
      <ErrorText>{error}</ErrorText>
      {!data && !error && (
        <p className="flex items-center gap-2 text-xs text-zinc-500">
          <Loader2 className="size-3.5 animate-spin" /> Cargando…
        </p>
      )}
      {data && data.months.length === 0 && (
        <p className="text-xs text-zinc-500">Sin pedidos en estos meses.</p>
      )}
      {data && data.months.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-xs tabular-nums">
            <thead className="bg-zinc-50 text-left text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th className="px-2 py-1.5 font-medium">Mes</th>
                <th className="px-2 py-1.5 text-right font-medium">Vendido</th>
                <th className="px-2 py-1.5 text-right font-medium">Ganancia</th>
                <th className="px-2 py-1.5 text-right font-medium">Entregado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {data.months.map((m) => (
                <tr key={m.month}>
                  <td className="px-2 py-1.5 capitalize">{monthLabel(m.month)}</td>
                  <td className="px-2 py-1.5 text-right">
                    <div className="font-medium">{money2(m.sales)}</div>
                    <div className="text-zinc-500">{plural(m.orders, "pedido", "pedidos")}</div>
                  </td>
                  <td className="px-2 py-1.5 text-right">
                    <div className="font-medium text-emerald-700 dark:text-emerald-400">
                      {money2(m.profit)}
                    </div>
                    {m.profitMissing > 0 && (
                      <div className="text-zinc-500" title="Pedidos sin costo de proveedor o envío">
                        {m.profitMissing} sin costos
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-right">
                    <div className="font-medium">{money2(m.deliveredSales)}</div>
                    <div className="text-zinc-500">
                      {m.delivered} entreg. · gana {money2(m.deliveredProfit)}
                    </div>
                    {(m.returned > 0 || m.cancelled > 0) && (
                      <div className="text-zinc-400">
                        {[
                          m.returned > 0 && `${m.returned} devueltos`,
                          m.cancelled > 0 && `${m.cancelled} cancel.`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-zinc-50 font-semibold dark:bg-zinc-900">
              <tr>
                <td className="px-2 py-1.5">Total</td>
                <td className="px-2 py-1.5 text-right">{money2(data.totals.sales)}</td>
                <td className="px-2 py-1.5 text-right text-emerald-700 dark:text-emerald-400">
                  {money2(data.totals.profit)}
                </td>
                <td className="px-2 py-1.5 text-right">
                  {money2(data.totals.deliveredSales)}
                  <div className="font-normal text-zinc-500">
                    gana {money2(data.totals.deliveredProfit)}
                  </div>
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {missing > 0 && (
        <p className="text-xs text-zinc-500">
          {plural(missing, "pedido no tiene", "pedidos no tienen")} costo de proveedor o envío: su
          ganancia no se cuenta.
        </p>
      )}
    </Section>
  );
}

type Impact = {
  name: string;
  members: number;
  orders: number;
  conversations: number;
  contacts: number;
  products: number;
  channels: number;
};

/** Borrar la tienda: muestra lo que se pierde y pide escribir su nombre exacto. */
function DeleteStore({ store, onDeleted }: { store: Store; onDeleted: () => Promise<void> }) {
  const [impact, setImpact] = useState<Impact | null>(null);
  const [confirm, setConfirm] = useState("");
  const [deleteOwner, setDeleteOwner] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const start = async () => {
    setError("");
    try {
      setImpact(await api<Impact>(`/api/admin/stores/${store.id}/impact`));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/stores/${store.id}`, {
        method: "DELETE",
        body: { confirm, deleteOwner },
      });
      await onDeleted();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 space-y-2 rounded-2xl border border-red-200 p-4 dark:border-red-900/60">
      <h3 className="flex items-center gap-2 text-sm font-semibold text-red-700 dark:text-red-400">
        <Trash2 className="size-4" /> Eliminar tienda
      </h3>
      {!impact ? (
        <>
          <p className="text-sm text-zinc-500">
            Borra la tienda y todo lo suyo. No se puede deshacer.
          </p>
          <button type="button" className="btn-ghost text-red-700" onClick={start}>
            Eliminar tienda…
          </button>
        </>
      ) : (
        <>
          <p className="text-sm">Se borrará para siempre:</p>
          <ul className="list-disc pl-5 text-sm text-zinc-600 dark:text-zinc-300">
            <li>{plural(impact.orders, "pedido", "pedidos")}</li>
            <li>
              {plural(impact.conversations, "conversación", "conversaciones")} y{" "}
              {plural(impact.contacts, "contacto", "contactos")}
            </li>
            <li>{plural(impact.products, "producto", "productos")}</li>
            <li>
              {plural(impact.channels, "canal de WhatsApp", "canales de WhatsApp")} (los de QR se
              desconectan)
            </li>
            <li>Integraciones, cobros, archivos subidos y su equipo ({impact.members})</li>
          </ul>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={deleteOwner}
              onChange={(e) => setDeleteOwner(e.target.checked)}
            />
            <span>
              Borrar también la cuenta del dueño
              {store.owner?.email ? ` (${store.owner.email})` : ""}, si no pertenece a otra tienda.
            </span>
          </label>
          <label className="label" htmlFor="confirm-delete">
            Escribe <b>{impact.name}</b> para confirmar
          </label>
          <input
            id="confirm-delete"
            className="input"
            autoComplete="off"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className="btn-danger"
              disabled={busy || confirm.trim() !== impact.name.trim()}
              onClick={remove}
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              Eliminar para siempre
            </button>
            <button
              type="button"
              className="btn-quiet"
              disabled={busy}
              onClick={() => {
                setImpact(null);
                setConfirm("");
              }}
            >
              Cancelar
            </button>
          </div>
        </>
      )}
      <ErrorText>{error}</ErrorText>
    </section>
  );
}

type Orphan = { id: string; name: string; email: string; createdAt: string };

/** Cuentas registradas que no crearon ni pertenecen a ninguna tienda. */
function OrphanAccounts() {
  const [list, setList] = useState<Orphan[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setList(await api<Orphan[]>("/api/admin/users/orphans"));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const remove = async (o: Orphan) => {
    if (!window.confirm(`¿Borrar la cuenta ${o.email}? No se puede deshacer.`)) return;
    setError("");
    try {
      await api(`/api/admin/users/${o.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  if (!list?.length && !error) return null;
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold">Cuentas sin tienda</h2>
        <p className="text-sm text-zinc-500">
          Se registraron pero no crearon una tienda ni fueron invitadas a una.
        </p>
      </div>
      <ErrorText>{error}</ErrorText>
      <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
        {(list ?? []).map((o) => (
          <li key={o.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{o.email}</p>
              <p className="text-xs text-zinc-500">
                {o.name || "Sin nombre"} · se registró el {fmtDate(o.createdAt)}
              </p>
            </div>
            <button
              type="button"
              className="btn-quiet btn-sm text-red-700"
              onClick={() => remove(o)}
            >
              <Trash2 /> Borrar
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 space-y-2 border-t border-zinc-200 pt-5 dark:border-zinc-800">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}
