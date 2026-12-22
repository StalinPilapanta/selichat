"use client";
import {
  agencyLabel,
  displayPhone,
  LOCAL_STAGES,
  ORDER_STAGES,
  type OrderStage,
  OWN_STOCK_STAGES,
  orderProfit,
} from "@chatea/shared";
import { KanbanSquare, List, MessageCircle, Package, Plus, Store, Upload, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { DateRangePicker, type DayRange } from "@/components/DateRangePicker";
import { AgencyView } from "@/components/orders/AgencyView";
import { OrderFormPanel, orderFormInitial } from "@/components/orders/OrderForm";
import {
  loadParkedByOrder,
  ParkedBadge,
  type ParkedByOrder,
  ParkedPackages,
} from "@/components/orders/ParkedPackages";
import { Profit, sumProfit } from "@/components/orders/Profit";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useDayRange } from "@/lib/day-range";
import { useStoreMode } from "@/lib/store-mode";

type Customer = {
  nombre: string;
  apellido: string;
  telefono: string;
  provincia: string;
  ciudad: string;
  direccion: string;
  referencia?: string;
  /** Retiro en agencia: NOMBRE---SECTOR---DIRECCIÓN. */
  agencia?: string;
};
type Order = {
  id: string;
  stage: OrderStage;
  /** Desde cuándo está en la etapa actual (según Dropi). */
  stageSince?: string | null;
  /** WhatsApp del contacto (da el código de país del teléfono del pedido). */
  contactPhone?: string | null;
  source: string;
  customer: Customer;
  items: { name: string; quantity: number; unitPrice: string; variant?: string }[];
  total: string;
  currency: string;
  /** Costos guardados al subir a Dropi: con ellos se calcula la ganancia. */
  supplierCost?: string | null;
  shippingCost?: string | null;
  rateType: string;
  dropiOrderId: string | null;
  dropiStatus: string | null;
  carrier: string | null;
  trackingCode: string | null;
  uploadError: string | null;
  risk: { deliveryRate: number | null; delivered: number; returned: number } | null;
  notes: string;
  conversationId: string | null;
  createdAt: string;
};
type Detail = Order & {
  events: {
    id: string;
    source: string;
    message: string;
    rawStatus: string | null;
    createdAt: string;
  }[];
};

/** Columnas del tablero (las etapas poco comunes se agrupan con su vecina). */
const COLUMNS: { title: string; stages: OrderStage[] }[] = [
  { title: "Por subir", stages: ["pendiente_subida", "error_subida", "revision"] },
  { title: "Por confirmar", stages: ["por_confirmar"] },
  { title: "Confirmado", stages: ["confirmado", "guia_generada"] },
  { title: "En camino", stages: ["en_transito"] },
  { title: "En agencia", stages: ["en_oficina"] },
  { title: "Novedad", stages: ["novedad"] },
  { title: "Entregado", stages: ["entregado"] },
  { title: "Devuelto / cancelado", stages: ["devolucion", "cancelado"] },
];

/** Columnas de pedidos terminados: en el tablero solo muestran las fechas elegidas. */
const FINAL_COLUMNS = new Set(["Entregado", "Devuelto / cancelado"]);

/** Inventario propio: pedidos apartados o por despachar (no van a Dropi). */
const OWN_COLUMN = {
  title: "Apartados / por despachar",
  stages: ["apartado", "por_entregar", "por_enviar"] as OrderStage[],
};
/** Con inventario propio (o si hay pedidos así) se suma la columna de apartados al inicio. */
const columnsFor = (own: boolean, orders: { stage: OrderStage }[]) =>
  own || orders.some((o) => OWN_COLUMN.stages.includes(o.stage))
    ? [OWN_COLUMN, ...COLUMNS]
    : COLUMNS;

const STAGE_STYLE: Partial<Record<OrderStage, string>> = {
  apartado: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200",
  por_entregar: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200",
  por_enviar: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200",
  error_subida: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  revision: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  novedad: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  entregado: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  devolucion: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
};

const money = (o: { total: string; currency: string }) =>
  `${Number(o.total).toFixed(2)} ${o.currency}`;
const when = (d: string) =>
  new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "short" }).format(new Date(d));
const fullName = (c: Customer) => [c.nombre, c.apellido].filter(Boolean).join(" ") || "Sin nombre";
/** «Provincia - Ciudad» (sin repetir si son iguales). */
const placeOf = (c: Customer) =>
  [c.provincia, c.ciudad]
    .map((x) => x?.trim())
    .filter((x, i, a): x is string => Boolean(x) && a.indexOf(x) === i)
    .join(" - ") || "—";
/** Agencia de retiro: QUITO_LA MARIN---… → «Quito - La Marin». */
const agencyShort = (reg?: string) =>
  (reg?.split("---")[0] ?? "")
    .replace(/_/g, " - ")
    .toLowerCase()
    .replace(/(^|[\s(-])\p{L}/gu, (m) => m.toUpperCase())
    .trim();
const cobro = (o: Order) => (o.rateType === "CON RECAUDO" ? "Contra entrega" : "Pagado");

function StageBadge({ stage }: { stage: OrderStage }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-[11px] ${STAGE_STYLE[stage] ?? "bg-zinc-100 dark:bg-zinc-800"}`}
    >
      {ORDER_STAGES[stage] ?? stage}
    </span>
  );
}

/** Días en la agencia sin retirar: a partir de 2 se marca para llamar al cliente. */
function DaysInAgency({ since }: { since?: string | null }) {
  if (!since) return null;
  const days = Math.floor((Date.now() - new Date(since).getTime()) / 86400_000);
  const tone =
    days >= 4
      ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
      : days >= 2
        ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
        : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300";
  return (
    <span className={`rounded-full px-1.5 py-0.5 text-[11px] ${tone}`}>
      {days === 0 ? "llegó hoy" : `${days} día${days === 1 ? "" : "s"} en agencia`}
    </span>
  );
}

/** Enlace directo a la conversación de WhatsApp del pedido (como en Leads). */
function ChatLink({ id, className = "" }: { id: string; className?: string }) {
  return (
    <Link
      href={`/panel/inbox?c=${id}`}
      onClick={(e) => e.stopPropagation()}
      className={`inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-brand-700 hover:underline dark:text-brand-400 ${className}`}
    >
      <MessageCircle className="size-3.5" />
      Ir a la conversación
    </Link>
  );
}

function Card({
  o,
  onOpen,
  parked,
}: {
  o: Order;
  onOpen: () => void;
  /** Paquetes iguales parados en su agencia (solo pedidos por subir). */
  parked?: ParkedByOrder[string];
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white text-sm hover:border-brand-400 dark:border-zinc-800 dark:bg-zinc-900">
      <button type="button" onClick={onOpen} className="w-full space-y-1.5 p-3 text-left">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate font-semibold text-zinc-900 dark:text-white">
              {fullName(o.customer)}
            </div>
            {o.customer.telefono && (
              <div className="text-xs font-medium text-zinc-800 tabular-nums dark:text-zinc-200">
                {displayPhone(o.customer.telefono, o.contactPhone)}
              </div>
            )}
          </div>
          <div className="shrink-0 text-right">
            <div className="text-xs font-medium">{money(o)}</div>
            <div className="text-[11px] text-zinc-500">{cobro(o)}</div>
          </div>
        </div>
        <div className="truncate text-xs text-zinc-600 dark:text-zinc-300">
          {o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
        </div>
        <dl className="grid grid-cols-[3.75rem_1fr] gap-x-2 text-[11px] text-zinc-500">
          <dt>Lugar</dt>
          <dd className="truncate text-zinc-700 dark:text-zinc-300">{placeOf(o.customer)}</dd>
          <dt>{o.customer.agencia ? "Agencia" : "Entrega"}</dt>
          <dd className="truncate text-zinc-700 dark:text-zinc-300">
            {o.customer.agencia ? agencyShort(o.customer.agencia) : "A domicilio"}
          </dd>
          <dt>Guía</dt>
          <dd className="truncate text-zinc-700 tabular-nums dark:text-zinc-300">
            {o.trackingCode ?? <span className="text-zinc-400">Sin guía</span>}
          </dd>
        </dl>
        <Profit value={orderProfit(o)} currency={o.currency} />
        <div className="flex flex-wrap items-center gap-1">
          <StageBadge stage={o.stage} />
          {o.dropiOrderId && <span className="text-[11px] text-zinc-500">#{o.dropiOrderId}</span>}
          {o.stage === "en_oficina" && <DaysInAgency since={o.stageSince} />}
          <ParkedBadge packages={parked} />
        </div>
        {o.uploadError && (
          <p className="line-clamp-2 text-[11px] text-red-600 dark:text-red-400">{o.uploadError}</p>
        )}
      </button>
      {o.conversationId && (
        <div className="border-t border-zinc-100 px-3 py-1.5 dark:border-zinc-800">
          <ChatLink id={o.conversationId} />
        </div>
      )}
    </div>
  );
}

const FIELDS: { key: keyof Customer; label: string }[] = [
  { key: "nombre", label: "Nombre" },
  { key: "apellido", label: "Apellido" },
  { key: "telefono", label: "Teléfono" },
  { key: "provincia", label: "Provincia" },
  { key: "ciudad", label: "Ciudad" },
  { key: "direccion", label: "Dirección" },
  { key: "referencia", label: "Referencia" },
];

function OrderPanel({
  id,
  onClose,
  onChange,
}: {
  id: string;
  onClose: () => void;
  onChange: () => void;
}) {
  const [o, setO] = useState<Detail | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  /**
   * Formulario para corregir y subir. Un pedido que aún no está en Dropi se abre directo en el
   * formulario; al cerrarlo queda el detalle (historial, aprobar o cancelar).
   */
  const [editing, setEditing] = useState<boolean | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<Detail>(`/api/orders/${id}`);
      const local = LOCAL_STAGES.includes(d.stage) && !d.dropiOrderId;
      // Con un paquete parado que le sirve se abre el detalle (para usarlo), no el formulario.
      const parked =
        local && d.customer.agencia
          ? await api<{ packages: unknown[] }>(`/api/orders/${id}/parked`)
              .then((r) => r.packages.length > 0)
              .catch(() => false)
          : false;
      setO(d);
      setEditing((e) => (e === null ? local && !parked : e));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const local = o ? LOCAL_STAGES.includes(o.stage) && !o.dropiOrderId : false;
  const store = useStoreMode();
  // Inventario propio: apartado / por entregar / por enviar, o enviado sin Dropi.
  const ownOpen = o ? !o.dropiOrderId && OWN_STOCK_STAGES.includes(o.stage) : false;
  const ownShipped = o
    ? !o.dropiOrderId && o.stage === "en_transito" && (store.own || o.carrier !== null)
    : false;
  const [tracking, setTracking] = useState("");
  const [carrierName, setCarrierName] = useState("");
  /** Costos a mano (formulario abierto) para calcular la ganancia. */
  const [costs, setCosts] = useState<{ supplier: string; shipping: string } | null>(null);
  const costsOf = (d: Detail) => ({
    supplier: d.supplierCost != null ? Number(d.supplierCost).toFixed(2) : "",
    shipping: d.shippingCost != null ? Number(d.shippingCost).toFixed(2) : "",
  });

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setError("");
    setNote("");
    try {
      await fn();
      await load();
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const saveCosts = () => {
    if (!costs) return;
    const value = (v: string) => {
      const t = v.trim().replace(",", ".");
      return t === "" ? null : t;
    };
    const supplierCost = value(costs.supplier);
    const shippingCost = value(costs.shipping);
    const bad = [supplierCost, shippingCost].some(
      (v) => v !== null && !/^\d{1,9}(\.\d{1,2})?$/.test(v),
    );
    if (bad) {
      setError("Escribe los costos como número, por ejemplo 12.50");
      return;
    }
    return run("costos", async () => {
      await api(`/api/orders/${id}`, { method: "PATCH", body: { supplierCost, shippingCost } });
      setCosts(null);
      setNote("Costos guardados ✓");
    });
  };
  const upload = (force = false) =>
    run("subir", async () => {
      const r = await api<{ result: { status: string } }>(`/api/orders/${id}/upload`, {
        method: "POST",
        body: { force },
      });
      if (r.result.status === "subido") setNote("Subido a Dropi ✓");
    });
  const linkChat = () =>
    run("vincular", async () => {
      await api(`/api/orders/${id}/conversation`, { method: "POST", body: {} });
      setNote("Vinculado a la conversación ✓ Desde ahora recibe los avisos por WhatsApp.");
    });
  const cancel = () => {
    if (!confirm("¿Cancelar este pedido? No se subirá a Dropi.")) return;
    run("cancelar", () => api(`/api/orders/${id}`, { method: "PATCH", body: { cancel: true } }));
  };
  /** Inventario propio: marcar enviado (con guía) o vendido; avisa al cliente si se puede. */
  const ownAction = (action: "enviado" | "vendido") =>
    run(action, async () => {
      const r = await api<{ notified: boolean }>(`/api/orders/${id}/own-stock`, {
        method: "POST",
        body: {
          action,
          ...(action === "enviado"
            ? {
                trackingCode: tracking.trim() || undefined,
                carrier: carrierName.trim() || undefined,
              }
            : {}),
        },
      });
      setNote(
        `${action === "vendido" ? "Marcado como vendido ✓" : "Marcado como enviado ✓"}${
          r.notified
            ? " Le avisamos al cliente por WhatsApp."
            : " (No se avisó al cliente: la ventana de 24 h de WhatsApp está cerrada o no hay chat.)"
        }`,
      );
    });
  const noShow = () => {
    if (!confirm("¿El cliente no vino? Se cancela el pedido y el stock vuelve a estar disponible."))
      return;
    run("cancelar", () => api(`/api/orders/${id}`, { method: "PATCH", body: { cancel: true } }));
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30">
      <button
        type="button"
        className="absolute inset-0 cursor-default"
        aria-label="Cerrar"
        onClick={onClose}
      />
      <aside className="relative h-full w-full max-w-md space-y-4 overflow-y-auto bg-white p-5 shadow-xl dark:bg-zinc-950">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold">{o ? fullName(o.customer) : "Pedido"}</h2>
            {o?.customer.telefono && (
              <p className="text-sm text-zinc-500">
                {displayPhone(o.customer.telefono, o.contactPhone)}
              </p>
            )}
            {o && (
              <p className="text-xs text-zinc-500">
                {when(o.createdAt)} ·{" "}
                {o.source === "ia"
                  ? "cerrado por la IA"
                  : o.source === "web"
                    ? "de la tienda web"
                    : "creado por un asesor"}
              </p>
            )}
          </div>
          <button type="button" className="btn-ghost" onClick={onClose} aria-label="Cerrar">
            ✕
          </button>
        </div>
        {!o ? (
          <ErrorText>{error}</ErrorText>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <StageBadge stage={o.stage} />
              {o.dropiOrderId && <span>Dropi #{o.dropiOrderId}</span>}
              {o.dropiStatus && <span className="text-xs text-zinc-500">({o.dropiStatus})</span>}
            </div>
            {(o.carrier || o.trackingCode) && (
              <p className="text-sm">
                {o.carrier}
                {o.trackingCode && (
                  <>
                    {" "}
                    · guía <b>{o.trackingCode}</b>
                  </>
                )}
              </p>
            )}

            <div className="rounded-lg border border-zinc-200 p-3 text-sm dark:border-zinc-800">
              {o.items.map((i) => (
                <div key={i.name} className="flex justify-between">
                  <span>
                    {i.quantity}× {i.name}
                    {i.variant ? ` (${i.variant})` : ""}
                  </span>
                  <span>{(Number(i.unitPrice) * i.quantity).toFixed(2)}</span>
                </div>
              ))}
              <div className="mt-1 flex justify-between border-t border-zinc-200 pt-1 font-medium dark:border-zinc-800">
                <span>
                  {ownOpen || ownShipped || (store.own && !o.dropiOrderId && !local)
                    ? "Total"
                    : `Total (${o.rateType === "CON RECAUDO" ? "contra entrega" : "pagado"})`}
                </span>
                <span>{money(o)}</span>
              </div>
              {(o.supplierCost != null || o.shippingCost != null) && (
                <div className="mt-1 space-y-0.5 text-xs text-zinc-500">
                  {o.supplierCost != null && (
                    <div className="flex justify-between">
                      <span>Costo de proveedor</span>
                      <span>−{Number(o.supplierCost).toFixed(2)}</span>
                    </div>
                  )}
                  {o.shippingCost != null && (
                    <div className="flex justify-between">
                      <span>Envío</span>
                      <span>−{Number(o.shippingCost).toFixed(2)}</span>
                    </div>
                  )}
                </div>
              )}
              <div className="mt-1 flex items-center justify-between gap-2">
                <button
                  type="button"
                  className="text-xs text-brand-700 hover:underline dark:text-brand-400"
                  onClick={() => setCosts(costs ? null : costsOf(o))}
                >
                  {orderProfit(o) == null ? "Agregar costos" : "Editar costos"}
                </button>
                <Profit value={orderProfit(o)} currency={o.currency} className="text-sm" />
              </div>
              {costs && (
                <form
                  className="mt-2 space-y-2 rounded-lg border border-zinc-200 p-2 text-xs dark:border-zinc-800"
                  onSubmit={(e) => {
                    e.preventDefault();
                    saveCosts();
                  }}
                >
                  <p className="text-zinc-500">
                    Se completan solos desde Dropi. Escríbelos aquí si Dropi no los da (producto
                    propio, envío pagado aparte…).
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1">
                      <span className="text-zinc-500">Costo de proveedor</span>
                      <input
                        className="input"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={costs.supplier}
                        onChange={(e) => setCosts({ ...costs, supplier: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-zinc-500">Envío</span>
                      <input
                        className="input"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={costs.shipping}
                        onChange={(e) => setCosts({ ...costs, shipping: e.target.value })}
                      />
                    </label>
                  </div>
                  <div className="flex gap-2">
                    <button type="submit" className="btn" disabled={busy === "costos"}>
                      Guardar costos
                    </button>
                    <button type="button" className="btn-ghost" onClick={() => setCosts(null)}>
                      Cancelar
                    </button>
                  </div>
                </form>
              )}
              {o.notes && <p className="mt-1 text-xs text-zinc-500">{o.notes}</p>}
            </div>

            {o.uploadError && (
              <div className="rounded-lg bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
                {o.uploadError}
              </div>
            )}
            {o.risk && (
              <p className="text-xs text-zinc-500">
                Huella: {o.risk.delivered} entregados, {o.risk.returned} devueltos
                {o.risk.deliveryRate != null && ` (${o.risk.deliveryRate}% de entrega)`}.
              </p>
            )}

            <div className="space-y-2">
              <h3 className="text-sm font-medium">Datos de entrega</h3>
              {o.customer.agencia && (
                <p className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm dark:border-sky-900 dark:bg-sky-950">
                  <span className="font-medium">Retira en agencia Servientrega:</span>{" "}
                  {agencyLabel(o.customer.agencia)}
                </p>
              )}
              <dl className="space-y-1 text-sm">
                {FIELDS.filter((f) => o.customer[f.key]?.trim()).map((f) => (
                  <div key={f.key} className="flex gap-2">
                    <dt className="w-24 shrink-0 text-zinc-500">{f.label}</dt>
                    <dd className="min-w-0 break-words">
                      {f.key === "telefono"
                        ? displayPhone(o.customer.telefono ?? "", o.contactPhone)
                        : o.customer[f.key]}
                    </dd>
                  </div>
                ))}
              </dl>
              {!local && o.dropiOrderId && (
                <p className="text-xs text-zinc-500">
                  Ya está en Dropi: los cambios de dirección o cancelación se hacen en Dropi.
                </p>
              )}
            </div>

            <ErrorText>{error}</ErrorText>
            {note && <p className="text-sm text-brand-700 dark:text-brand-400">{note}</p>}
            {local && o.customer.agencia && (
              <ParkedPackages
                orderId={o.id}
                name={fullName(o.customer)}
                total={o.total}
                onDone={async (msg) => {
                  setNote(msg);
                  await load();
                  onChange();
                }}
              />
            )}
            {local && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={!!busy}
                  onClick={() => setEditing(true)}
                >
                  <Upload className="size-4" />
                  Revisar y subir a Dropi
                </button>
                {o.stage === "revision" && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!!busy}
                    onClick={() => upload(true)}
                  >
                    {busy === "subir" ? "Subiendo…" : "Aprobar y subir"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-ghost text-red-600"
                  disabled={!!busy}
                  onClick={cancel}
                >
                  Cancelar pedido
                </button>
              </div>
            )}
            {(ownOpen || ownShipped) && (
              <div className="space-y-3 rounded-lg border border-violet-200 bg-violet-50 p-3 text-sm dark:border-violet-900 dark:bg-violet-950">
                <p className="font-medium">
                  {o.stage === "apartado"
                    ? "Apartado: el cliente lo retira en tu local."
                    : o.stage === "por_entregar"
                      ? "Por entregar a domicilio."
                      : o.stage === "por_enviar"
                        ? "Por enviar a la agencia Servientrega."
                        : "Enviado: márcalo vendido cuando el cliente lo reciba."}
                </p>
                {(o.stage === "por_entregar" || o.stage === "por_enviar") && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      className="input"
                      placeholder="Número de guía (opcional)"
                      value={tracking}
                      onChange={(e) => setTracking(e.target.value)}
                    />
                    <input
                      className="input"
                      placeholder={
                        o.stage === "por_enviar" ? "SERVIENTREGA" : "Transportadora o motorizado"
                      }
                      value={carrierName}
                      onChange={(e) => setCarrierName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-secondary sm:col-span-2"
                      disabled={!!busy}
                      onClick={() => ownAction("enviado")}
                    >
                      {busy === "enviado" ? "Guardando…" : "Marcar enviado"}
                    </button>
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn"
                    disabled={!!busy}
                    onClick={() => ownAction("vendido")}
                  >
                    {busy === "vendido" ? "Guardando…" : "Vendido"}
                  </button>
                  {ownOpen && (
                    <button
                      type="button"
                      className="btn-ghost text-red-600"
                      disabled={!!busy}
                      onClick={noShow}
                    >
                      {o.stage === "apartado" ? "No vino" : "Cancelar pedido"}
                    </button>
                  )}
                </div>
              </div>
            )}
            {o.conversationId ? (
              <Link
                href={`/panel/inbox?c=${o.conversationId}`}
                className="block text-sm text-brand-700 hover:underline dark:text-brand-400"
              >
                Ver la conversación →
              </Link>
            ) : (
              o.stage !== "cancelado" && (
                <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-900 dark:bg-amber-950">
                  <p>
                    Sin conversación de WhatsApp: los avisos usan el chat de este teléfono si
                    existe. Vincúlalo para verlo en la bandeja y mover el lead.
                  </p>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!!busy}
                    onClick={linkChat}
                  >
                    {busy === "vincular" ? "Vinculando…" : "Vincular a la conversación"}
                  </button>
                </div>
              )
            )}

            {editing && local && (
              <OrderFormPanel
                initial={orderFormInitial(o)}
                orderId={o.id}
                uploadByDefault
                title="Revisar y subir a Dropi"
                subtitle={
                  o.uploadError
                    ? `No se subió: ${o.uploadError}`
                    : "Revisa los datos antes de subirlos; puedes corregir lo que haga falta."
                }
                onClose={() => setEditing(false)}
                onCreated={async (_id, result) => {
                  setEditing(false);
                  setNote(
                    !result
                      ? "Datos guardados. Queda por subir a Dropi."
                      : result.status === "subido"
                        ? "Subido a Dropi ✓"
                        : result.status === "revision"
                          ? "No se subió: quedó en «Revisar» para un dueño o administrador."
                          : "Datos guardados, pero no se pudo subir: revisa el motivo.",
                  );
                  await load();
                  onChange();
                }}
              />
            )}
            <div>
              <h3 className="mb-2 text-sm font-medium">Historial</h3>
              <ol className="space-y-2 border-l border-zinc-200 pl-3 text-xs dark:border-zinc-800">
                {o.events.map((e) => (
                  <li key={e.id}>
                    <span className="text-zinc-500">
                      {when(e.createdAt)} · {e.source}
                    </span>
                    <div>{e.message || e.rawStatus}</div>
                  </li>
                ))}
              </ol>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/** Suma de los pedidos de una columna (con su moneda). */
function columnTotal(list: Order[]) {
  if (!list.length) return "";
  const sum = list.reduce((s, o) => s + Number(o.total), 0);
  return `${sum.toFixed(2)} ${list[0]?.currency ?? ""}`;
}

// ---------- Vista Lista ----------

/**
 * Consulta de /api/orders: con búsqueda, todo el historial; si no, los días elegidos (en el
 * tablero, lo que sigue en curso siempre y lo terminado solo de esos días). null = esperar.
 */
function ordersQuery(vista: "tablero" | "lista", range: DayRange | null, search: string) {
  const q = search.trim();
  if (q.length >= 2) return `q=${encodeURIComponent(q)}`;
  if (!range) return null;
  return `vista=${vista}&desdeDia=${range.from}&hastaDia=${range.to}`;
}

/**
 * Lista de pedidos: pestañas por estado con su contador, filtros por fecha y producto,
 * y una fila por pedido que abre el mismo panel de detalle del tablero. Pide al servidor solo
 * los pedidos del rango de fechas, así no se cargan todos de golpe.
 */
function OrdersList({
  match,
  version,
  onOpen,
  columns,
  range,
  search,
  parked,
}: {
  /** Pedidos por subir con un paquete igual parado en su agencia. */
  parked: ParkedByOrder;
  /** Días elegidos arriba (los mismos del tablero): pedidos creados en esos días. */
  range: DayRange | null;
  /** Búsqueda (2+ letras): en todo el historial, sin importar las fechas. */
  search: string;
  /** Columnas del tablero (con inventario propio suma la de apartados). */
  columns: { title: string; stages: OrderStage[] }[];
  /** Buscador y etapa que vienen de la página (los mismos del tablero). */
  match: (o: Order) => boolean;
  /** Cambia en cada «Actualizar» o cambio de un pedido: vuelve a pedir la lista. */
  version: number;
  onOpen: (id: string) => void;
}) {
  const [tab, setTab] = useState<string>("Todos");
  const [product, setProduct] = useState("");
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState("");

  const query = ordersQuery("lista", range, search);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version fuerza la recarga
  useEffect(() => {
    if (!query) return;
    let alive = true;
    api<Order[]>(`/api/orders?${query}`)
      .then((r) => {
        if (!alive) return;
        setOrders(r);
        setError("");
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [query, version]);

  const all = orders ?? [];
  const productNames = [...new Set(all.flatMap((o) => o.items.map((i) => i.name)))].sort();
  // Buscador y producto primero; las pestañas cuentan sobre ese resultado.
  const filtered = all.filter(
    (o) => match(o) && (!product || o.items.some((i) => i.name === product)),
  );
  const tabs = [
    { title: "Todos", stages: null as OrderStage[] | null },
    ...columns.map((c) => ({ title: c.title, stages: c.stages as OrderStage[] | null })),
  ];
  const current = tabs.find((t) => t.title === tab) ?? tabs[0];
  const rows = current?.stages
    ? filtered.filter((o) => current.stages?.includes(o.stage))
    : filtered;
  const sum = rows.reduce((acc, o) => acc + Number(o.total), 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select
          className="input w-auto"
          aria-label="Producto"
          value={product}
          onChange={(e) => setProduct(e.target.value)}
        >
          <option value="">Todos los productos</option>
          {productNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {product && (
          <button type="button" className="btn-ghost" onClick={() => setProduct("")}>
            Quitar producto
          </button>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      {all.length >= 1000 && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          Se muestran los 1000 pedidos más recientes de estas fechas. Acorta el rango para ver el
          resto.
        </p>
      )}

      <div className="flex gap-1 overflow-x-auto border-b border-zinc-200 dark:border-zinc-800">
        {tabs.map((t) => {
          const n = t.stages
            ? filtered.filter((o) => t.stages?.includes(o.stage)).length
            : filtered.length;
          const active = t.title === current?.title;
          return (
            <button
              key={t.title}
              type="button"
              onClick={() => setTab(t.title)}
              aria-pressed={active}
              className={`-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${
                active
                  ? "border-brand-600 font-medium text-brand-800 dark:text-brand-300"
                  : "border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
              }`}
            >
              {t.title}
              <span className="rounded-full bg-zinc-100 px-1.5 text-xs dark:bg-zinc-800">{n}</span>
            </button>
          );
        })}
      </div>

      {orders === null ? (
        <p className="py-6 text-center text-sm text-zinc-500">Cargando pedidos…</p>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-zinc-500">No hay pedidos con estos filtros.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-sm">
            <thead className="bg-zinc-50 text-left text-xs text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th className="px-3 py-2 font-medium">Cliente</th>
                <th className="px-3 py-2 font-medium">Provincia - Ciudad</th>
                <th className="px-3 py-2 font-medium">Agencia / entrega</th>
                <th className="px-3 py-2 font-medium">Producto</th>
                <th className="px-3 py-2 text-right font-medium">Cobro</th>
                <th className="px-3 py-2 font-medium">Guía</th>
                <th className="px-3 py-2 font-medium">Estado</th>
                <th className="px-3 py-2 font-medium">Origen</th>
                <th className="px-3 py-2 font-medium">Fecha</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {rows.map((o) => (
                <tr
                  key={o.id}
                  onClick={() => onOpen(o.id)}
                  className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900"
                >
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      className="text-left font-semibold text-zinc-900 hover:underline dark:text-white"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpen(o.id);
                      }}
                    >
                      {fullName(o.customer)}
                    </button>
                    {o.customer.telefono && (
                      <div className="text-xs font-medium text-zinc-800 tabular-nums dark:text-zinc-200">
                        {displayPhone(o.customer.telefono, o.contactPhone)}
                      </div>
                    )}
                    {o.conversationId && <ChatLink id={o.conversationId} className="mt-0.5" />}
                  </td>
                  <td className="px-3 py-2">{placeOf(o.customer)}</td>
                  <td className="max-w-48 px-3 py-2">
                    <div className="truncate">
                      {o.customer.agencia ? agencyShort(o.customer.agencia) : "A domicilio"}
                    </div>
                  </td>
                  <td className="max-w-64 px-3 py-2">
                    <div className="truncate">
                      {o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <div>{money(o)}</div>
                    <div className="text-xs text-zinc-500">{cobro(o)}</div>
                    <Profit value={orderProfit(o)} currency={o.currency} />
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                    {o.trackingCode ?? <span className="text-xs text-zinc-400">Sin guía</span>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <StageBadge stage={o.stage} />
                      {o.stage === "en_oficina" && <DaysInAgency since={o.stageSince} />}
                      {o.dropiOrderId && (
                        <span className="text-[11px] text-zinc-500">#{o.dropiOrderId}</span>
                      )}
                      <ParkedBadge packages={parked[o.id]} />
                    </div>
                    {o.uploadError && (
                      <div className="mt-0.5 max-w-56 truncate text-[11px] text-red-600 dark:text-red-400">
                        {o.uploadError}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-zinc-500">
                    {o.source === "ia" ? "IA" : o.source === "web" ? "Web" : "Asesor"}
                  </td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap text-zinc-500">
                    {when(o.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-zinc-50 text-sm dark:bg-zinc-900">
              <tr>
                <td className="px-3 py-2 text-zinc-500" colSpan={4}>
                  {rows.length} pedido{rows.length === 1 ? "" : "s"}
                </td>
                <td className="px-3 py-2 text-right font-medium whitespace-nowrap">
                  {sum.toFixed(2)} {rows[0]?.currency ?? ""}
                  <Profit {...sumProfit(rows)} currency={rows[0]?.currency} />
                </td>
                <td colSpan={4} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}

/** useSearchParams necesita un Suspense para que la página se pueda prerenderizar. */
export default function OrdersPageRoute() {
  return (
    <Suspense>
      <OrdersPage />
    </Suspense>
  );
}

type View = "tablero" | "lista" | "agencia";

function OrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState("");
  // La búsqueda va al servidor (todo el historial) un momento después de dejar de escribir.
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(q), 400);
    return () => clearTimeout(t);
  }, [q]);
  /** Fechas del tablero y la lista; se recuerdan en este equipo. */
  const { range, today, setRange } = useDayRange("selichat:rangoPedidos", "30d");
  const query = ordersQuery("tablero", range, search);
  const [creating, setCreating] = useState(false);
  /** Etapas a mostrar cuando se llega desde el Inicio (?etapa=novedad,en_oficina). */
  const [only, setOnly] = useState<OrderStage[] | null>(null);
  /** Solo los pedidos a los que les faltan costos (enlace «N sin costos» del Inicio). */
  const [noCosts, setNoCosts] = useState(false);
  /** Tablero o lista; se recuerda en este equipo. */
  const [view, setView] = useState<View>("tablero");
  useEffect(() => {
    try {
      const saved = localStorage.getItem("selichat:vistaPedidos");
      if (saved === "lista" || saved === "agencia") setView(saved);
    } catch {}
  }, []);
  const switchView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem("selichat:vistaPedidos", v);
    } catch {}
  };

  const params = useSearchParams();
  const router = useRouter();
  // Enlaces desde el Inicio, la barra superior y los avisos: ?etapa=…, ?pedido=…, ?nuevo=1.
  // Se leen en vivo: funcionan aunque ya se esté en Pedidos.
  useEffect(() => {
    const stages = (params.get("etapa") ?? "")
      .split(",")
      .filter((x): x is OrderStage => x in ORDER_STAGES);
    setOnly(stages.length ? stages : null);
    const faltan = params.get("costos") === "faltan";
    setNoCosts(faltan);
    if (faltan) setView("lista");
    const pedido = params.get("pedido");
    const nuevo = params.get("nuevo");
    if (pedido) setOpen(pedido);
    if (nuevo) setCreating(true);
    // Enlace del resumen de Telegram: abre directo la vista «En agencia».
    if (params.get("vista") === "agencia") setView("agencia");
    // Acciones de una sola vez: se quitan de la dirección para poder repetirlas.
    if (pedido || nuevo) {
      const etapa = params.get("etapa");
      router.replace(etapa ? `/panel/pedidos?etapa=${etapa}` : "/panel/pedidos", {
        scroll: false,
      });
    }
  }, [params, router]);
  const clearFilter = () => {
    setOnly(null);
    setNoCosts(false);
    router.replace("/panel/pedidos", { scroll: false });
  };

  /** Sube en cada recarga para que la vista Lista vuelva a pedir sus pedidos. */
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  /** Pedidos por subir con un paquete igual parado en su agencia (etiqueta en la tarjeta). */
  const [parked, setParked] = useState<ParkedByOrder>({});
  const load = useCallback(async () => {
    setVersion((v) => v + 1);
    loadParkedByOrder()
      .then(setParked)
      .catch(() => setParked({}));
    if (!query) return;
    try {
      setOrders(await api<Order[]>(`/api/orders?${query}`));
      setLoaded(true);
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [query]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const needle = q.trim().toLowerCase();
  const matches = (o: Order) =>
    (!only || only.includes(o.stage)) &&
    (!noCosts || (o.stage !== "cancelado" && orderProfit(o) == null)) &&
    (!needle ||
      [fullName(o.customer), o.customer.telefono, o.customer.ciudad, o.dropiOrderId ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle));
  const searching = search.trim().length >= 2;
  const shown = orders.filter(matches);
  const pending = orders.filter((o) => LOCAL_STAGES.includes(o.stage)).length;
  const { own } = useStoreMode();
  const columns = columnsFor(own, orders);

  return (
    <>
      <PageHeader
        icon={Package}
        title="Pedidos"
        description={
          own
            ? "Ventas cerradas por la IA o por tu equipo: apartados en tu local, envíos y ventas."
            : "Ventas cerradas por la IA o por tu equipo, su subida a Dropi y su estado logístico."
        }
        actions={
          <button type="button" className="btn" onClick={() => setCreating(true)}>
            <Plus className="size-4" /> Nuevo pedido
          </button>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="flex rounded-xl border border-zinc-200 p-0.5 dark:border-zinc-800">
          {(
            [
              ["tablero", "Tablero", KanbanSquare],
              ["lista", "Lista", List],
              ["agencia", "En agencia", Store],
            ] as const
          ).map(([k, label, Icon]) => (
            <button
              key={k}
              type="button"
              aria-pressed={view === k}
              onClick={() => switchView(k)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm ${
                view === k
                  ? "bg-brand-600 text-brand-ink"
                  : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              }`}
            >
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </div>
        <input
          className="input max-w-xs"
          placeholder="Buscar por nombre, teléfono, ciudad o #Dropi"
          title="Busca en todos los pedidos, sin importar las fechas"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {view !== "agencia" && range && today && !searching && (
          <DateRangePicker value={range} today={today} onChange={setRange} />
        )}
        {searching && <span className="text-xs text-zinc-500">Buscando en todas las fechas</span>}
        <button type="button" className="btn-ghost" onClick={load}>
          Actualizar
        </button>
        {(only || noCosts) && (
          <span className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-2.5 py-1 text-xs text-brand-800 dark:bg-brand-950 dark:text-brand-200">
            Solo:{" "}
            {[
              ...(only ?? []).map((s) => ORDER_STAGES[s]),
              ...(noCosts ? ["sin costos (ábrelos para agregarlos)"] : []),
            ].join(", ")}
            <button type="button" aria-label="Ver todos" onClick={clearFilter}>
              <X className="size-3.5" />
            </button>
          </span>
        )}
        {pending > 0 && (
          <span className="text-sm text-amber-700 dark:text-amber-400">
            {pending} pedido{pending === 1 ? "" : "s"} sin subir a Dropi
          </span>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      {loaded && !orders.length && !error && view === "tablero" && (searching || range) && (
        <p className="text-sm text-zinc-500">
          {searching
            ? "Ningún pedido coincide con la búsqueda."
            : "No hay pedidos en curso ni terminados en estas fechas."}
        </p>
      )}
      {view === "agencia" && <AgencyView version={version} query={q} onOpen={setOpen} />}
      {view === "lista" && (
        <OrdersList
          match={matches}
          version={version}
          onOpen={setOpen}
          columns={columns}
          range={range}
          search={search}
          parked={parked}
        />
      )}
      {orders.length > 0 && view === "tablero" && (
        <div className="flex gap-3 overflow-x-auto pb-4">
          {columns.map((col) => {
            const list = shown.filter((o) => col.stages.includes(o.stage));
            return (
              <section key={col.title} className="w-64 shrink-0">
                <h2 className="mb-2 text-sm font-medium">
                  <span className="flex items-center justify-between">
                    <span
                      title={
                        FINAL_COLUMNS.has(col.title) && !searching
                          ? "Solo los que terminaron en las fechas elegidas"
                          : undefined
                      }
                    >
                      {col.title}
                      {FINAL_COLUMNS.has(col.title) && !searching && (
                        <span className="ml-1 text-xs font-normal text-zinc-500">· fechas</span>
                      )}
                    </span>
                    <span className="text-xs text-zinc-500">{list.length}</span>
                  </span>
                  {list.length > 0 && (
                    <span className="block text-xs font-normal text-brand-700 dark:text-brand-400">
                      {columnTotal(list)}
                      <Profit {...sumProfit(list)} currency={list[0]?.currency} />
                    </span>
                  )}
                </h2>
                <div className="space-y-2">
                  {list.map((o) => (
                    <Card key={o.id} o={o} onOpen={() => setOpen(o.id)} parked={parked[o.id]} />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {open && <OrderPanel id={open} onClose={() => setOpen(null)} onChange={load} />}
      {creating && (
        <OrderFormPanel
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            // Que el pedido nuevo se vea aunque se viniera filtrando por otra etapa.
            clearFilter();
            load();
            setOpen(id);
          }}
        />
      )}
    </>
  );
}
