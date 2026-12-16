"use client";
/**
 * Vista «En agencia»: pedidos que esperan retiro, del que lleva más días al más reciente,
 * con el estado de la gestión y acciones rápidas (abrir el chat, recordar, llamar, anotar).
 * Sirve para trabajar a quienes no retiran antes de que la agencia devuelva el paquete.
 */
import { PICKUP_STATUS, type PickupStatus } from "@chatea/shared";
import {
  Bell,
  MapPin,
  MessageCircle,
  NotebookPen,
  PackageCheck,
  Phone,
  Send,
  Store,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type AgencyOrder = {
  id: string;
  conversationId: string | null;
  name: string;
  phone: string;
  contactPhone: string | null;
  product: string;
  total: string;
  currency: string;
  cashOnDelivery: boolean;
  trackingCode: string | null;
  agencyName: string;
  agencyInfo: string;
  agencyAddress: string;
  agencyHours: string;
  agencyMap: string;
  createdAt: string;
  dropiOrderId: string | null;
  city: string;
  days: number | null;
  left: number | null;
  status: PickupStatus;
  note: string;
  promisedFor: string | null;
  photoMessageId: string | null;
  agencyWhatsapp: string | null;
  notices: number;
  lastNoticeAt: string | null;
  reply: { body: string; at: string } | null;
};
type Summary = {
  total: number;
  atRisk: number;
  uncontacted: number;
  pickedUp: number;
  toCollect: string;
  returnDays: number;
};

const STATUS_STYLE: Record<PickupStatus, string> = {
  sin_contactar: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  avisado: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  confirmo: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
  no_contesta: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  retirado: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
  no_quiere: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
};
const MANUAL: PickupStatus[] = ["confirmo", "no_contesta", "retirado", "no_quiere"];

/** Enlace de WhatsApp a la agencia con el mensaje listo para que registre el retiro. */
function agencyLink(o: AgencyOrder) {
  if (!o.agencyWhatsapp) return "";
  const guia = o.trackingCode ? `N° ${o.trackingCode}` : "de su pedido";
  const fecha = new Intl.DateTimeFormat("es", { day: "2-digit", month: "2-digit" }).format(
    new Date(),
  );
  const text = `Buen día, el cliente ${o.name} retiró el paquete con guía ${guia} el ${fecha}. En el sistema aún aparece en oficina, ¿nos ayudan a actualizarlo? Gracias.`;
  return `https://wa.me/${o.agencyWhatsapp}?text=${encodeURIComponent(text)}`;
}

/** Celular del cliente en formato internacional (Ecuador): 0962770292 / 962770292 → 593962770292. */
function waNumber(o: AgencyOrder) {
  const d = o.phone.replace(/\D/g, "");
  if (/^5939\d{8}$/.test(d)) return d;
  if (/^0?9\d{8}$/.test(d)) return `593${d.slice(-9)}`;
  const c = (o.contactPhone ?? "").replace(/\D/g, "");
  return c.length >= 10 ? c : d;
}

/** Celular como lo escribe la gente en Ecuador: 962770292 → 0962770292. */
function localPhone(o: AgencyOrder) {
  const n = waNumber(o);
  return n.startsWith("593") ? `0${n.slice(3)}` : n;
}

/** Mensaje del reporte «Pedidos en agencia» (Telegram), con el enlace del mapa. */
function pickupMessage(o: AgencyOrder) {
  const first = (o.name.split(" ")[0] ?? "").toLowerCase();
  const nombre = first && first !== "sin" ? first[0]?.toUpperCase() + first.slice(1) : "";
  return [
    nombre ? `Hola ${nombre} 👋` : null,
    `📦 *Servientrega* le confirma que su producto *${o.product}* ya se encuentra disponible en la agencia.`,
    "",
    `🏢 Agencia: ${o.agencyName || o.city}`,
    o.agencyAddress ? `📍 Dirección: ${o.agencyAddress}` : null,
    o.trackingCode ? `🔖 Guía: ${o.trackingCode}` : null,
    o.agencyHours ? `🕒 Horario: ${o.agencyHours}` : null,
    o.agencyMap ? `🗺️ Ubicación: ${o.agencyMap}` : null,
    "",
    "Para retirarlo solo indique su número de guía en la agencia.",
    "¿Nos confirma si lo va a retirar el día de hoy? 🙌",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

const waWebLink = (o: AgencyOrder) =>
  `https://web.whatsapp.com/send?phone=${waNumber(o)}&text=${encodeURIComponent(pickupMessage(o))}`;

/** Avisos abiertos en WhatsApp Web desde esta lista (por pedido, en este navegador). */
const SENT_KEY = "selichat.agencia.enviados";
function readSent(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SENT_KEY) ?? "{}");
  } catch {
    return {};
  }
}

const shortDate = (d: string) =>
  new Intl.DateTimeFormat("es", { day: "2-digit", month: "2-digit", year: "numeric" }).format(
    new Date(d),
  );

const when = (d: string) =>
  new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "short" }).format(new Date(d));
const day = (d: string) =>
  new Intl.DateTimeFormat("es", { weekday: "short", day: "numeric", month: "short" }).format(
    new Date(`${d}T12:00:00`),
  );

function Stat({ label, value, tone = "" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-2xl bg-zinc-50 px-4 py-3 dark:bg-zinc-900">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className={`text-2xl font-semibold tabular-nums ${tone}`}>{value}</div>
    </div>
  );
}

/** Anotar qué pasó con el retiro. */
function PickupForm({
  o,
  onSaved,
  onCancel,
}: {
  o: AgencyOrder;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<PickupStatus>(
    MANUAL.includes(o.status) ? o.status : "confirmo",
  );
  const [note, setNote] = useState(o.note);
  const [promisedFor, setPromisedFor] = useState(o.promisedFor ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(clear = false) {
    setBusy(true);
    setError("");
    try {
      await api(`/api/orders/${o.id}/pickup`, {
        method: "PUT",
        body: clear
          ? { status: null }
          : {
              status,
              note,
              promisedFor: status === "confirmo" && promisedFor ? promisedFor : null,
            },
      });
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex flex-wrap gap-1.5">
        {MANUAL.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
            className={`rounded-full px-3 py-1 text-xs ${
              status === s
                ? "bg-brand-600 text-brand-ink"
                : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            {PICKUP_STATUS[s]}
          </button>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
        {status === "confirmo" && (
          <label className="block">
            <span className="label">¿Qué día retira?</span>
            <input
              className="input"
              type="date"
              value={promisedFor}
              onChange={(e) => setPromisedFor(e.target.value)}
            />
          </label>
        )}
        <label className={`block ${status === "confirmo" ? "" : "sm:col-span-2"}`}>
          <span className="label">Nota</span>
          <input
            className="input"
            placeholder="Ej. pasa el sábado, retira su hermano…"
            value={note}
            maxLength={300}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => save()}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
        {MANUAL.includes(o.status) && (
          <button
            type="button"
            className="btn-ghost btn-sm text-zinc-500"
            disabled={busy}
            onClick={() => save(true)}
          >
            Borrar anotación
          </button>
        )}
      </div>
    </div>
  );
}

function Row({
  o,
  n,
  sent,
  onSent,
  onChange,
  onOpen,
}: {
  o: AgencyOrder;
  n: number;
  sent: boolean;
  onSent: (id: string) => void;
  onChange: () => void;
  onOpen: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const left = o.left ?? 99;
  const tone =
    left <= 2
      ? "text-red-600 dark:text-red-400"
      : (o.days ?? 0) >= 3
        ? "text-amber-600 dark:text-amber-400"
        : "";
  const old = (o.days ?? 0) >= 3;

  async function pickedUp() {
    if (!confirm(`¿${o.name} ya retiró el pedido? Se dejan de enviar recordatorios.`)) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api(`/api/orders/${o.id}/pickup`, { method: "PUT", body: { status: "retirado" } });
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function remind() {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await api(`/api/orders/${o.id}/pickup/remind`, { method: "POST", body: {} });
      setNote("Recordatorio enviado ✓");
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      className={`border-t border-zinc-200 px-4 py-3 dark:border-zinc-800 ${
        old ? "bg-amber-50/60 dark:bg-amber-950/20" : ""
      }`}
    >
      <div className="grid gap-3 lg:grid-cols-[1.5rem_5.5rem_minmax(0,1.3fr)_minmax(0,1.5fr)_9.5rem] lg:items-start">
        <div className="hidden text-sm text-zinc-500 tabular-nums lg:block">{n}</div>

        {/* Pedido: fecha, días en la agencia y cuántos quedan */}
        <div className="flex items-baseline gap-3 lg:block">
          <div className="text-xs text-zinc-500 tabular-nums">{shortDate(o.createdAt)}</div>
          <div className={`text-xl font-semibold tabular-nums ${tone}`}>
            {o.days ?? "?"}
            <span className="text-sm font-normal"> d</span>
          </div>
          <div className="text-xs text-zinc-500">
            {left === 0 ? "se devuelve hoy" : `queda${left === 1 ? "" : "n"} ${left}`}
          </div>
        </div>

        {/* Cliente: nombre y celular resaltados; abajo producto, cobro y guía */}
        <div className="min-w-0">
          <button
            type="button"
            className="text-left font-semibold text-zinc-900 hover:underline dark:text-white"
            onClick={() => onOpen(o.id)}
          >
            {o.name}
          </button>
          <a
            href={`tel:+${waNumber(o)}`}
            className="block font-semibold text-zinc-900 tabular-nums dark:text-white"
          >
            {localPhone(o)}
          </a>
          <div className="mt-1 text-sm text-zinc-600 dark:text-zinc-300">{o.product}</div>
          <div className="text-sm">
            {o.cashOnDelivery ? (
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                Cobrar ${Number(o.total).toFixed(2)}
              </span>
            ) : (
              <span className="text-zinc-500">${Number(o.total).toFixed(2)} (pagado)</span>
            )}
          </div>
          {o.trackingCode && (
            <div className="text-sm text-zinc-600 tabular-nums dark:text-zinc-300">
              Guía {o.trackingCode}
              {o.dropiOrderId && (
                <span className="text-xs text-zinc-500"> · #{o.dropiOrderId}</span>
              )}
            </div>
          )}
        </div>

        {/* Agencia: nombre, dirección, horario y mapa */}
        <div className="min-w-0 text-sm">
          <div className="font-medium">{o.city || o.agencyName}</div>
          {o.city && o.agencyName && <div className="text-xs text-zinc-500">{o.agencyName}</div>}
          {o.agencyAddress && (
            <div className="text-xs text-zinc-500 dark:text-zinc-400">{o.agencyAddress}</div>
          )}
          {o.agencyHours && (
            <div className="text-xs text-zinc-500 dark:text-zinc-400">🕒 {o.agencyHours}</div>
          )}
          {o.agencyMap && (
            <a
              href={o.agencyMap}
              target="_blank"
              rel="noreferrer"
              className="mt-0.5 inline-flex items-center gap-1 text-xs text-brand-700 hover:underline dark:text-brand-400"
            >
              <MapPin className="size-3" /> Ver en el mapa
            </a>
          )}
          <div className="mt-1.5 space-y-0.5">
            <span
              className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_STYLE[o.status]}`}
            >
              {PICKUP_STATUS[o.status]}
              {o.status === "confirmo" && o.promisedFor ? ` · ${day(o.promisedFor)}` : ""}
            </span>
            {o.status === "retirado" && (
              <div className="text-xs text-zinc-600 dark:text-zinc-400">
                {o.photoMessageId ? "📷 Envió el comprobante" : "Sin foto del comprobante"} · no se
                le envían recordatorios
              </div>
            )}
            {o.note && <div className="text-xs text-zinc-600 dark:text-zinc-400">{o.note}</div>}
            {o.reply && (
              <div
                className="truncate text-xs text-brand-700 dark:text-brand-400"
                title={o.reply.body}
              >
                Respondió: «{o.reply.body || "(archivo)"}»
              </div>
            )}
            <div className="text-xs text-zinc-500">
              {o.lastNoticeAt
                ? `Último aviso: ${when(o.lastNoticeAt)} · ${o.notices} enviado${o.notices === 1 ? "" : "s"}`
                : "Sin avisos enviados"}
            </div>
          </div>
        </div>

        {/* Acciones: Enviar WhatsApp y debajo las de siempre */}
        <div className="flex flex-wrap gap-1.5 lg:flex-col">
          <a
            href={waWebLink(o)}
            target="_blank"
            rel="noreferrer"
            onClick={() => onSent(o.id)}
            title="Abre WhatsApp Web con el mensaje de retiro y el mapa de la agencia"
            className={`btn btn-sm justify-center ${
              sent
                ? "bg-zinc-600 text-white hover:bg-zinc-500"
                : "bg-emerald-600 text-white hover:bg-emerald-500"
            }`}
          >
            <Send className="size-3.5" /> Enviar WhatsApp{sent ? " ✓" : ""}
          </a>
          {o.conversationId && (
            <Link href={`/panel/inbox?c=${o.conversationId}`} className="btn-secondary btn-sm">
              <MessageCircle className="size-3.5" /> Abrir chat
            </Link>
          )}
          {o.status === "retirado" ? (
            agencyLink(o) ? (
              <a
                href={agencyLink(o)}
                target="_blank"
                rel="noreferrer"
                className="btn-secondary btn-sm"
                title="Abre WhatsApp con el mensaje listo para la agencia"
              >
                <Store className="size-3.5" /> Escribir a la agencia
              </a>
            ) : (
              <span className="text-xs text-zinc-500">La agencia no tiene WhatsApp</span>
            )
          ) : (
            <>
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={busy}
                onClick={remind}
              >
                <Bell className="size-3.5" /> {busy ? "Enviando…" : "Recordar ya"}
              </button>
              <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={pickedUp}>
                <PackageCheck className="size-3.5" /> Ya retiró
              </button>
            </>
          )}
          <a href={`tel:+${waNumber(o)}`} className="btn-ghost btn-sm">
            <Phone className="size-3.5" /> Llamar
          </a>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setEditing((v) => !v)}>
            <NotebookPen className="size-3.5" /> Anotar
          </button>
        </div>
      </div>
      {note && <p className="mt-2 text-sm text-brand-700 dark:text-brand-400">{note}</p>}
      <ErrorText>{error}</ErrorText>
      {editing && (
        <PickupForm
          o={o}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChange();
          }}
        />
      )}
    </li>
  );
}

export function AgencyView({
  version,
  query = "",
  onOpen,
}: {
  /** Cambia cuando la página pide recargar. */
  version: number;
  /** Lo que se escribe en el buscador de Pedidos (nombre, celular, ciudad, guía o #Dropi). */
  query?: string;
  onOpen: (id: string) => void;
}) {
  const [data, setData] = useState<{ summary: Summary; orders: AgencyOrder[] } | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<PickupStatus | "todos">("todos");
  const [sent, setSent] = useState<Record<string, number>>({});
  useEffect(() => setSent(readSent()), []);
  const markSent = (id: string) => {
    const next = { ...readSent(), [id]: Date.now() };
    setSent(next);
    try {
      localStorage.setItem(SENT_KEY, JSON.stringify(next));
    } catch {}
  };

  const load = useCallback(() => {
    api<{ summary: Summary; orders: AgencyOrder[] }>("/api/orders/agency")
      .then((r) => {
        setData(r);
        setError("");
      })
      .catch((e) => setError(errorMessage(e)));
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version fuerza la recarga
  useEffect(load, [load, version]);

  if (!data) return <ErrorText>{error}</ErrorText>;
  const { summary, orders } = data;
  const count = (s: PickupStatus) => orders.filter((o) => o.status === s).length;
  const needle = query.trim().replace(/^#/, "").toLowerCase();
  const shown = (filter === "todos" ? orders : orders.filter((o) => o.status === filter)).filter(
    (o) =>
      !needle ||
      [
        o.name,
        o.phone,
        localPhone(o),
        o.city,
        o.agencyName,
        o.trackingCode ?? "",
        o.dropiOrderId ?? "",
        o.product,
      ]
        .join(" ")
        .toLowerCase()
        .includes(needle),
  );

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="En agencia" value={String(summary.total)} />
        <Stat
          label="Se devuelven en 2 días o menos"
          value={String(summary.atRisk)}
          tone={summary.atRisk ? "text-red-600 dark:text-red-400" : ""}
        />
        <Stat label="Sin contactar" value={String(summary.uncontacted)} />
        <Stat
          label="Retiraron · falta Servientrega"
          value={String(summary.pickedUp ?? 0)}
          tone={summary.pickedUp ? "text-sky-600 dark:text-sky-400" : ""}
        />
        <Stat label="Valor por cobrar" value={`$${summary.toCollect}`} />
      </div>
      <p className="text-xs text-zinc-500">
        Del que lleva más días al más reciente. La agencia devuelve el paquete a los{" "}
        {summary.returnDays} días de haber llegado.
      </p>
      <div className="flex flex-wrap gap-1.5">
        {(["todos", ...(Object.keys(PICKUP_STATUS) as PickupStatus[])] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={filter === s}
            onClick={() => setFilter(s)}
            className={`rounded-full px-3 py-1 text-xs ${
              filter === s
                ? "bg-brand-600 text-brand-ink"
                : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            {s === "todos" ? `Todos ${orders.length}` : `${PICKUP_STATUS[s]} ${count(s)}`}
          </button>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
      {shown.length === 0 ? (
        <p className="card text-sm text-zinc-500">
          {orders.length === 0
            ? "No hay pedidos esperando en agencia."
            : needle
              ? "Ningún pedido en agencia coincide con la búsqueda."
              : "Ningún pedido con ese estado."}
        </p>
      ) : (
        <ul className="card p-0">
          <li className="hidden grid-cols-[1.5rem_5.5rem_minmax(0,1.3fr)_minmax(0,1.5fr)_9.5rem] gap-3 px-4 py-2 text-xs font-medium tracking-wide text-zinc-500 uppercase lg:grid">
            <span>#</span>
            <span>Pedido</span>
            <span>Cliente / Celular</span>
            <span>Ciudad / Agencia</span>
            <span>WhatsApp</span>
          </li>
          {shown.map((o, i) => (
            <Row
              key={o.id}
              o={o}
              n={i + 1}
              sent={Boolean(sent[o.id])}
              onSent={markSent}
              onChange={load}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
