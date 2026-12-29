"use client";
import { BUSINESS_INFO, type BusinessType, ORDER_STAGES, type OrderStage } from "@chatea/shared";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Circle,
  Package,
  Plus,
  ShoppingBag,
  TrendingUp,
  Truck,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { DateRangePicker } from "@/components/DateRangePicker";
import { Profit } from "@/components/orders/Profit";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useActiveOrganization, useSession } from "@/lib/auth-client";
import { useDayRange } from "@/lib/day-range";

type Dashboard = {
  currency: string;
  today: { orders: number; amount: number };
  last30: {
    orders: number;
    amount: number;
    delivered: number;
    deliveredAmount: number;
    returned: number;
    deliveryRate: number | null;
  };
  range: {
    today: string;
    from: string;
    to: string;
    orders: number;
    amount: number;
    cancelled: number;
    delivered: number;
    deliveredAmount: number;
    profit: number;
    profitMissing: number;
    deliveredProfit: number;
    deliveredProfitMissing: number;
    returned: number;
    deliveryRate: number | null;
  };
  stages: Record<
    OrderStage,
    { count: number; amount: number; profit: number; profitMissing: number }
  >;
  attention: {
    novedad: number;
    agencyOverdue: number;
    revision: number;
    uploadErrors: number;
    toUpload: number;
  };
  leads: { open: number };
  recent: {
    id: string;
    stage: OrderStage;
    customer: { nombre?: string; apellido?: string; ciudad?: string };
    items: { name: string; quantity: number }[];
    total: string;
    currency: string;
    source: string;
    createdAt: string;
    profit: number | null;
  }[];
  business: BusinessType;
  setup: Record<
    "team" | "ai" | "settings" | "products" | "whatsapp" | "dropi" | "delivery",
    boolean
  >;
};

type Step = { key: keyof Dashboard["setup"]; title: string; desc: string; href: string };

/** Primeros pasos según el tipo de negocio (lo demás del panel es igual para todos). */
function stepsFor(business: BusinessType): Step[] {
  const items = BUSINESS_INFO[business].items;
  const own = business !== "dropshipping";
  const steps: (Step | false)[] = [
    {
      key: "whatsapp",
      title: "Conecta WhatsApp",
      desc: "Tu número de WhatsApp Business; los mensajes llegan a Conversaciones.",
      href: "/panel/integraciones/whatsapp",
    },
    {
      key: "ai",
      title: "Conecta un modelo de IA",
      desc:
        business === "restaurante"
          ? "Claude, OpenAI, Grok, Gemini u OpenRouter para que la IA tome los pedidos."
          : "Claude, OpenAI, Grok, Gemini u OpenRouter para que la IA venda por ti.",
      href: "/panel/integraciones/ia",
    },
    {
      key: "products",
      title: `Carga tus ${items}`,
      desc:
        business === "restaurante"
          ? "Sube la foto o el PDF de tu menú y la IA arma los platos con sus precios."
          : own
            ? "Sube la foto o el PDF de tu lista de precios, o créalos uno por uno."
            : "Impórtalos de Dropi, créalos con IA desde la ficha o tráelos de Chatea Pro.",
      href: own ? "/panel/catalogo/desde-foto" : "/panel/catalogo",
    },
    business === "dropshipping" && {
      key: "dropi",
      title: "Conecta Dropi",
      desc: "Los pedidos confirmados se suben solos y su estado vuelve aquí.",
      href: "/panel/integraciones/dropi",
    },
    own && {
      key: "delivery",
      title: business === "restaurante" ? "Define retiro y delivery" : "Define cómo entregas",
      desc:
        business === "restaurante"
          ? "Dirección y horario del local, si haces delivery y su costo."
          : "Retiro en tu local, envío a domicilio o a agencia, y la ficha del local.",
      href: "/panel/configuracion",
    },
    {
      key: "settings",
      title: "Define país, moneda y horario",
      desc: "Horario en el que la IA puede escribir a tus clientes.",
      href: "/panel/configuracion",
    },
  ];
  return steps.filter((x): x is Step => Boolean(x));
}

/** Tramos del envío: cada uno abre Pedidos filtrado por sus etapas. */
const TRAMOS: { title: string; stages: OrderStage[]; tone?: string }[] = [
  { title: "Por subir", stages: ["pendiente_subida", "error_subida", "revision"] },
  { title: "Por confirmar", stages: ["por_confirmar"] },
  { title: "Confirmado", stages: ["confirmado", "guia_generada"] },
  { title: "En camino", stages: ["en_transito"] },
  { title: "En agencia", stages: ["en_oficina"] },
  { title: "Con novedad", stages: ["novedad"], tone: "text-amber-600 dark:text-amber-400" },
];

const ordersLink = (stages: OrderStage[]) => `/panel/pedidos?etapa=${stages.join(",")}`;

function formatMoney(currency: string) {
  return (n: number) => {
    try {
      return new Intl.NumberFormat("es-EC", { style: "currency", currency }).format(n);
    } catch {
      return `${n.toFixed(2)} ${currency}`;
    }
  };
}

function Kpi({
  icon: Icon,
  label,
  value,
  hint,
  href,
  extra,
}: {
  icon: typeof Package;
  label: string;
  value: string;
  hint: string;
  href?: string;
  /** Debajo del valor (la ganancia en los montos). */
  extra?: React.ReactNode;
}) {
  const body = (
    <>
      <div className="flex items-center gap-2 text-sm text-zinc-500">
        <span className="grid size-8 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
          <Icon className="size-4" />
        </span>
        {label}
      </div>
      <div className="mt-3 text-2xl font-semibold tracking-tight">{value}</div>
      {extra && <div className="mt-0.5 [&>div]:text-sm">{extra}</div>}
      <div className="mt-1 text-xs text-zinc-500">{hint}</div>
    </>
  );
  return href ? (
    <Link href={href} className="card hover:border-brand-500">
      {body}
    </Link>
  ) : (
    <div className="card">{body}</div>
  );
}

function Setup({ setup, business }: { setup: Dashboard["setup"]; business: BusinessType }) {
  const STEPS = stepsFor(business);
  const done = STEPS.filter((s) => setup[s.key]).length;
  if (done === STEPS.length) return null;
  return (
    <section className="card p-0">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 p-4 dark:border-zinc-800">
        <div>
          <h2 className="font-medium">
            Primeros pasos · {BUSINESS_INFO[business].emoji} {BUSINESS_INFO[business].label}
          </h2>
          <p className="text-sm text-zinc-500">
            {done} de {STEPS.length} listos
          </p>
        </div>
        <div className="h-2 w-32 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
          <div
            className="h-full bg-brand-600"
            style={{ width: `${(done / STEPS.length) * 100}%` }}
          />
        </div>
      </div>
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
        {STEPS.map((s) => {
          const ok = setup[s.key];
          return (
            <li key={s.key}>
              <Link
                href={s.href}
                className="flex items-center gap-3 p-4 hover:bg-zinc-50 dark:hover:bg-zinc-900"
              >
                {ok ? (
                  <CheckCircle2 className="size-5 shrink-0 text-brand-600" />
                ) : (
                  <Circle className="size-5 shrink-0 text-zinc-400" />
                )}
                <div className="min-w-0 flex-1">
                  <div className={`font-medium ${ok ? "text-zinc-400 line-through" : ""}`}>
                    {s.title}
                  </div>
                  <div className="text-sm text-zinc-500">{s.desc}</div>
                </div>
                {!ok && <ChevronRight className="size-4 shrink-0 text-zinc-400" />}
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Attention({ a }: { a: Dashboard["attention"] }) {
  const rows: { n: number; text: string; href: string; danger?: boolean }[] = [
    {
      n: a.novedad,
      text: "con novedad: responde al cliente para no perder la venta",
      href: ordersLink(["novedad"]),
      danger: true,
    },
    {
      n: a.agencyOverdue,
      text: "en agencia hace 2 días o más sin retirar: llama al cliente",
      href: ordersLink(["en_oficina"]),
      danger: true,
    },
    {
      n: a.uploadErrors,
      text: "con error al subir a Dropi: revisa los datos y reintenta",
      href: ordersLink(["error_subida"]),
      danger: true,
    },
    {
      n: a.revision,
      text: "por revisar por riesgo del comprador",
      href: ordersLink(["revision"]),
    },
    {
      n: a.toUpload,
      text: "sin subir a Dropi",
      href: ordersLink(["pendiente_subida"]),
    },
  ].filter((r) => r.n > 0);

  return (
    <section className="card">
      <h2 className="mb-3 flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 text-amber-500" /> Requiere atención
      </h2>
      {rows.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-zinc-500">
          <CheckCircle2 className="size-4 text-brand-600" /> Todo en orden por ahora.
        </p>
      ) : (
        <ul className="space-y-1">
          {rows.map((r) => (
            <li key={r.href}>
              <Link
                href={r.href}
                className="flex items-center gap-3 rounded-lg p-2 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-900"
              >
                <span
                  className={`grid h-7 min-w-7 place-items-center rounded-full px-2 text-xs font-semibold ${
                    r.danger
                      ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
                      : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                  }`}
                >
                  {r.n}
                </span>
                <span className="flex-1">
                  {r.n === 1 ? "Pedido" : "Pedidos"} {r.text}
                </span>
                <ChevronRight className="size-4 text-zinc-400" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** «hoy», «ayer», «del 01/12 al 10/12»… para los textos del Inicio. */
function periodLabel(r: Dashboard["range"]) {
  const dm = (x: string) => `${x.slice(8, 10)}/${x.slice(5, 7)}`;
  if (r.from === r.to) {
    if (r.to === r.today) return "hoy";
    const y = new Date(Date.parse(`${r.today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
    return r.to === y ? "ayer" : `el ${dm(r.from)}`;
  }
  return `del ${dm(r.from)} al ${dm(r.to)}`;
}

export default function Page() {
  const { data: session } = useSession();
  const { data: org } = useActiveOrganization();
  const [d, setD] = useState<Dashboard | null>(null);
  const [error, setError] = useState("");
  const { range, setRange } = useDayRange("selichat:rangoInicio", "hoy");
  const [loading, setLoading] = useState(false);
  const from = range?.from;
  const to = range?.to;

  useEffect(() => {
    if (!from || !to) return;
    let alive = true;
    const load = async () => {
      setLoading(true);
      try {
        const x = await api<Dashboard>(`/api/dashboard?desde=${from}&hasta=${to}`);
        if (alive) {
          setD(x);
          setError("");
        }
      } catch (e) {
        if (alive) setError(errorMessage(e));
      } finally {
        if (alive) setLoading(false);
      }
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [from, to]);

  const rangeLabel = d ? periodLabel(d.range) : "";

  const money = formatMoney(d?.currency ?? "USD");
  const firstName = session?.user.name?.split(" ")[0] ?? "";

  return (
    <>
      <PageHeader
        title={`Hola${firstName ? `, ${firstName}` : ""}`}
        description={`Así va ${org?.name ?? "tu tienda"} ${rangeLabel || "hoy"}.`}
        actions={
          <>
            {d && (
              <DateRangePicker
                value={{ from: d.range.from, to: d.range.to }}
                today={d.range.today}
                onChange={setRange}
              />
            )}
            <Link href="/panel/pedidos?nuevo=1" className="btn">
              <Plus className="size-4" /> Nuevo pedido
            </Link>
          </>
        }
      />
      <ErrorText>{error}</ErrorText>
      {!d ? (
        !error && <p className="text-sm text-zinc-500">Cargando…</p>
      ) : (
        <div className={`space-y-4 transition-opacity ${loading ? "opacity-60" : ""}`}>
          <Setup setup={d.setup} business={d.business ?? "dropshipping"} />

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi
              icon={ShoppingBag}
              label="Pedidos"
              value={String(d.range.orders)}
              hint={
                d.range.cancelled
                  ? `sin cancelar · ${d.range.cancelled} cancelado${d.range.cancelled === 1 ? "" : "s"}`
                  : "sin cancelar"
              }
              href="/panel/pedidos"
            />
            <Kpi
              icon={TrendingUp}
              label="Vendido"
              value={money(d.range.amount)}
              extra={
                d.range.orders > 0 && (
                  <Profit
                    value={d.range.profitMissing >= d.range.orders ? null : d.range.profit}
                    missing={d.range.profitMissing}
                    missingHref="/panel/pedidos?costos=faltan"
                    currency={d.currency}
                  />
                )
              }
              hint={`en ${d.range.orders} pedido${d.range.orders === 1 ? "" : "s"}`}
            />
            <Kpi
              icon={Package}
              label="Entregado"
              value={money(d.range.deliveredAmount)}
              extra={
                d.range.delivered > 0 && (
                  <Profit
                    value={
                      d.range.deliveredProfitMissing >= d.range.delivered
                        ? null
                        : d.range.deliveredProfit
                    }
                    missing={d.range.deliveredProfitMissing}
                    missingHref="/panel/pedidos?costos=faltan&etapa=entregado"
                    currency={d.currency}
                  />
                )
              }
              hint={[
                `${d.range.delivered} entregado${d.range.delivered === 1 ? "" : "s"}`,
                d.range.returned
                  ? `${d.range.returned} devuelto${d.range.returned === 1 ? "" : "s"}`
                  : "",
                d.range.deliveryRate === null
                  ? ""
                  : `${Math.round(d.range.deliveryRate * 100)}% de entrega`,
              ]
                .filter(Boolean)
                .join(" · ")}
              href={ordersLink(["entregado"])}
            />
            <Kpi
              icon={Users}
              label="Leads abiertos"
              value={String(d.leads.open)}
              hint="Interesados y con datos"
              href="/panel/leads"
            />
          </div>

          <section className="card">
            <h2 className="mb-1 flex items-center gap-2 font-medium">
              <Truck className="size-4 text-brand-600" /> Envíos en curso
            </h2>
            <p className="mb-3 text-sm text-zinc-500">Toca un tramo para ver esos pedidos.</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              {TRAMOS.map((t) => {
                const count = t.stages.reduce((s, k) => s + d.stages[k].count, 0);
                const amount = t.stages.reduce((s, k) => s + d.stages[k].amount, 0);
                const profit = t.stages.reduce((s, k) => s + d.stages[k].profit, 0);
                const missing = t.stages.reduce((s, k) => s + d.stages[k].profitMissing, 0);
                return (
                  <Link
                    key={t.title}
                    href={ordersLink(t.stages)}
                    className="rounded-xl border border-zinc-200 p-3 hover:border-brand-500 dark:border-zinc-800"
                  >
                    <div className={`text-2xl font-semibold ${count ? (t.tone ?? "") : ""}`}>
                      {count}
                    </div>
                    <div className="text-sm">{t.title}</div>
                    <div className="text-xs text-zinc-500">{money(amount)}</div>
                    {count > 0 && (
                      <Profit
                        value={missing === count ? null : profit}
                        missing={missing === count ? 0 : missing}
                        currency={d.currency}
                      />
                    )}
                  </Link>
                );
              })}
            </div>
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <Attention a={d.attention} />
            <section className="card">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="font-medium">Pedidos recientes · {rangeLabel}</h2>
                <Link
                  href="/panel/pedidos"
                  className="text-sm text-brand-700 hover:underline dark:text-brand-400"
                >
                  Ver todos
                </Link>
              </div>
              {d.recent.length === 0 ? (
                <p className="text-sm text-zinc-500">
                  {d.range.from === d.range.to && d.range.to === d.range.today
                    ? "Todavía no hay pedidos hoy. Llegan cuando un cliente confirma con la IA, o créalo tú con «Nuevo pedido»."
                    : "No hay pedidos en estas fechas."}
                </p>
              ) : (
                <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {d.recent.map((o) => (
                    <li key={o.id}>
                      <Link
                        href={`/panel/pedidos?pedido=${o.id}`}
                        className="flex items-center gap-3 py-2 text-sm hover:opacity-80"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">
                            {[o.customer.nombre, o.customer.apellido].filter(Boolean).join(" ") ||
                              "Sin nombre"}
                          </div>
                          <div className="truncate text-xs text-zinc-500">
                            {o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
                            {o.customer.ciudad ? ` · ${o.customer.ciudad}` : ""}
                            {o.source === "ia" ? " · IA" : o.source === "web" ? " · Web" : ""}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div>{money(Number(o.total))}</div>
                          <Profit value={o.profit} currency={o.currency} />
                          <div className="text-xs text-zinc-500">{ORDER_STAGES[o.stage]}</div>
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}
