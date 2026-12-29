"use client";
/**
 * Vista «En agencia»: pedidos que esperan retiro, del que lleva más días al más reciente,
 * con el estado de la gestión y acciones rápidas (abrir el chat, recordar, llamar, anotar).
 * Sirve para trabajar a quienes no retiran antes de que la agencia devuelva el paquete.
 */
import {
  FOLLOWUP_CHANNEL,
  FOLLOWUP_RESULT,
  type FollowupChannel,
  type FollowupResult,
  PICKUP_STATUS,
  type PickupStatus,
  servientregaTrackingUrl,
} from "@chatea/shared";
import {
  Bell,
  Bot,
  CalendarClock,
  History,
  MapPin,
  MessageCircle,
  NotebookPen,
  PackageCheck,
  PackageOpen,
  Phone,
  Send,
  Store,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { FollowupForm, FollowupTimeline } from "@/components/orders/Followups";
import { ReassignConfirm, reassign } from "@/components/orders/ParkedPackages";
import { Profit } from "@/components/orders/Profit";
import { Transfers } from "@/components/orders/Transfers";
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
  agencyPhone?: string;
  agencyMap: string;
  createdAt: string;
  dropiOrderId: string | null;
  profit: number | null;
  city: string;
  /** Provincia de la agencia. */
  province?: string;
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
  attempts: number;
  lastAttempt: {
    at: string;
    channel: FollowupChannel;
    result: FollowupResult;
    byName: string | null;
    note: string | null;
  } | null;
  /** Llamadas con IA de esta estadía en la agencia (ISO). */
  callTimes?: string[];
  /** Última llamada con IA: iniciada (esperando resultado), terminada o fallida. */
  lastCall?: {
    at: string;
    estado: string;
    result: FollowupResult | null;
    alerta: string | null;
    note: string | null;
    duracion: number | null;
    error: string | null;
  } | null;
  nextAt: string | null;
  due: boolean;
  /** Pedidos nuevos (aún sin subir) para esta agencia con el mismo producto. */
  waiting?: {
    orderId: string;
    name: string;
    total: string;
    createdAt: string;
    /** El paquete trae otro regalo/adicional que el de ese pedido. */
    extrasDiffer?: boolean;
    /** El pedido es para otra agencia de la provincia: hay que trasladar el paquete. */
    transfer?: boolean;
    agencyName?: string;
  }[];
};
type Summary = {
  total: number;
  atRisk: number;
  uncontacted: number;
  dueToday?: number;
  pickedUp: number;
  toCollect: string;
  profitToCollect?: string;
  profitMissing?: number;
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

/** En qué quedó la última llamada con IA (para la línea «Última llamada» y su filtro). */
type CallState = "sin_llamar" | "esperando" | "contesto" | "no_contesto" | "alerta";
const CALL_STATE: Record<CallState, string> = {
  sin_llamar: "Sin llamar",
  esperando: "Llamando / esperando permiso",
  contesto: "Contestó",
  no_contesto: "No contestó",
  alerta: "Con alerta",
};
const CALL_PROBLEM: Record<string, string> = {
  no_hizo_pedido: "dice que no hizo ese pedido",
  no_lo_quiere: "ya no lo quiere",
  agencia_cerrada: "la agencia estaba cerrada o no le entregaron",
  otro: "otro problema",
};
function callState(o: AgencyOrder): CallState {
  const c = o.lastCall;
  if (!c) return "sin_llamar";
  if (c.alerta) return "alerta";
  if (c.error) return "no_contesto";
  if (c.estado === "iniciada") return "esperando";
  return c.result && c.result !== "no_contesta" && c.result !== "numero_errado"
    ? "contesto"
    : "no_contesto";
}
const CALL_TONE: Record<CallState, string> = {
  sin_llamar: "text-zinc-500",
  esperando: "text-zinc-600 dark:text-zinc-400",
  contesto: "text-emerald-700 dark:text-emerald-400",
  no_contesto: "text-red-700 dark:text-red-400",
  alerta: "font-medium text-amber-700 dark:text-amber-400",
};

/**
 * Teléfonos de la agencia tal como vienen en el directorio («09-92182721 / 04-2601234 ext. 3300»):
 * cada número con su enlace para llamar (sin la extensión).
 */
function phoneParts(raw: string) {
  return raw
    .split(/\s*(?:\/|,|;|\s-\s|\bY\b)\s*/i)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((text) => {
      const digits = text.replace(/\s*ext\..*$/i, "").replace(/\D/g, "");
      return { text, tel: digits.length >= 7 ? digits : "" };
    });
}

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

function Stat({
  label,
  value,
  tone = "",
  extra,
}: {
  label: string;
  value: string;
  tone?: string;
  extra?: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl bg-zinc-50 px-4 py-3 dark:bg-zinc-900">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className={`text-2xl font-semibold tabular-nums ${tone}`}>{value}</div>
      {extra}
    </div>
  );
}

/** ¿Fue hoy? (hora local) */
const isToday = (d: string) => new Date(d).toDateString() === new Date().toDateString();
/** «hoy 10:05», «ayer 18:00» o «lun 15 dic 10:00». */
function relative(d: string) {
  const t = new Date(d);
  const hm = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit" }).format(t);
  const diff = Math.round(
    (new Date(t.toDateString()).getTime() - new Date(new Date().toDateString()).getTime()) /
      86400_000,
  );
  if (diff === 0) return `hoy ${hm}`;
  if (diff === -1) return `ayer ${hm}`;
  if (diff === 1) return `mañana ${hm}`;
  return when(d);
}

/** «SAN MIGUEL DE BOLIVAR» → «San Miguel de Bolivar» (como se lee en la ficha). */
const placeName = (s: string) =>
  s
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/(^|\s)(\p{L})/gu, (_m, sp: string, c: string) => sp + c.toUpperCase())
    .replace(/\s(De|Del|La|Las|Los|Y)\b/g, (m) => m.toLowerCase());

function Row({
  o,
  n,
  onChange,
  onOpen,
  canCall = false,
  notifyPreviousDefault = false,
  onNotice,
}: {
  o: AgencyOrder;
  n: number;
  onChange: () => void;
  onOpen: (id: string) => void;
  /** La casilla «Avisar al cliente anterior» viene marcada (aviso «Paquete reasignado»). */
  notifyPreviousDefault?: boolean;
  /** Mensaje para arriba de la lista (la fila desaparece al reasignar el paquete). */
  onNotice?: (message: string) => void;
  /** La tienda conectó las llamadas con IA (Integraciones → Llamadas IA). */
  canCall?: boolean;
}) {
  /** Formulario abierto (con el canal elegido) o cerrado. */
  const [editing, setEditing] = useState<FollowupChannel | null>(null);
  const [history, setHistory] = useState(false);
  const [version, setVersion] = useState(0);
  const sent = Boolean(
    o.lastAttempt && o.lastAttempt.channel === "whatsapp" && isToday(o.lastAttempt.at),
  );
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

  /** Registra la gestión sin abrir el formulario (WhatsApp enviado, ya retiró). */
  async function quick(channel: FollowupChannel, result: FollowupResult) {
    await api(`/api/orders/${o.id}/followups`, {
      method: "POST",
      body: { channel, result, note: "" },
    });
    setVersion((v) => v + 1);
    onChange();
  }

  async function pickedUp() {
    if (!confirm(`¿${o.name} ya retiró el pedido? Se dejan de enviar recordatorios.`)) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      await quick("otro", "ya_retiro");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function aiCall() {
    if (!confirm(`¿Llamar con IA a ${o.name}? El agente le pregunta qué día retira.`)) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      const r = await api<{ to: string; channel?: string }>(`/api/orders/${o.id}/call`, {
        method: "POST",
        body: {},
      });
      setNote(
        r.channel === "whatsapp"
          ? `Llamando por WhatsApp al ${r.to}… si aún no dio permiso, primero le llega la solicitud; el resultado aparece en el historial al colgar.`
          : `Llamando al ${r.to}… el resultado aparece en el historial al colgar.`,
      );
      setVersion((v) => v + 1);
      setHistory(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  /** Pedido nuevo al que se le está por dar este paquete (confirmación abierta). */
  const [giving, setGiving] = useState<NonNullable<AgencyOrder["waiting"]>[number] | null>(null);

  /** Un pedido nuevo usa este paquete: no se envía otro y este pedido se cancela. */
  async function giveTo(w: NonNullable<AgencyOrder["waiting"]>[number], notifyPrevious: boolean) {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const message = await reassign({
        fromOrderId: o.id,
        toOrderId: w.orderId,
        fromName: o.name,
        notifyPrevious,
      });
      if (onNotice) onNotice(message);
      else setNote(message);
      setGiving(null);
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
            <Profit value={o.profit} currency={o.currency} />
          </div>
          {o.trackingCode && (
            <div className="text-sm text-zinc-600 tabular-nums dark:text-zinc-300">
              Guía {o.trackingCode}
              {o.dropiOrderId && (
                <span className="text-xs text-zinc-500"> · #{o.dropiOrderId}</span>
              )}
              <a
                href={servientregaTrackingUrl(o.trackingCode)}
                target="_blank"
                rel="noreferrer"
                className="block text-xs text-brand-700 underline dark:text-brand-300"
              >
                Ver estado de la guía en Servientrega
              </a>
            </div>
          )}
        </div>

        {/* Agencia: nombre, dirección, horario y mapa */}
        <div className="min-w-0 text-sm">
          {/* El nombre de la agencia es lo que se busca: va destacado; la ciudad, en la línea de abajo. */}
          <div className="flex items-center gap-1.5 text-base font-semibold text-zinc-900 dark:text-white">
            <Store className="size-4 shrink-0 text-brand-600 dark:text-brand-400" aria-hidden />
            <span>{o.agencyName || o.city}</span>
          </div>
          {(o.province || o.city) && (
            <div className="text-xs text-zinc-600 dark:text-zinc-300">
              {[
                o.province && `Provincia: ${placeName(o.province)}`,
                o.city && `Ciudad: ${placeName(o.city)}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          )}
          {o.agencyAddress && (
            <div className="text-xs text-zinc-500 dark:text-zinc-400">{o.agencyAddress}</div>
          )}
          {o.agencyHours && (
            <div className="text-xs text-zinc-500 dark:text-zinc-400">🕒 {o.agencyHours}</div>
          )}
          {o.agencyPhone && (
            <div className="text-xs text-zinc-600 dark:text-zinc-300">
              📞{" "}
              {phoneParts(o.agencyPhone).map((p, i) => (
                <span key={p.text}>
                  {i > 0 && " · "}
                  {p.tel ? (
                    <a href={`tel:${p.tel}`} className="tabular-nums hover:underline">
                      {p.text}
                    </a>
                  ) : (
                    <span className="tabular-nums">{p.text}</span>
                  )}
                </span>
              ))}
            </div>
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
            {o.lastAttempt ? (
              <div className="text-xs text-zinc-700 dark:text-zinc-300">
                <span className="font-medium">
                  {o.attempts} gestión{o.attempts === 1 ? "" : "es"}
                </span>{" "}
                · última {relative(o.lastAttempt.at)}
                {o.lastAttempt.byName ? ` por ${o.lastAttempt.byName}` : ""}:{" "}
                {FOLLOWUP_CHANNEL[o.lastAttempt.channel]} ·{" "}
                {FOLLOWUP_RESULT[o.lastAttempt.result]?.toLowerCase()}
              </div>
            ) : (
              <div className="text-xs text-zinc-500">Nadie lo ha gestionado todavía</div>
            )}
            {o.lastCall && (
              <div className={`text-xs ${CALL_TONE[callState(o)]}`} title={o.lastCall.note ?? ""}>
                📞 Última llamada {relative(o.lastCall.at)}:{" "}
                {o.lastCall.error
                  ? `no salió (${o.lastCall.error})`
                  : o.lastCall.alerta
                    ? `⚠️ ${CALL_PROBLEM[o.lastCall.alerta] ?? o.lastCall.alerta}`
                    : CALL_STATE[callState(o)].toLowerCase()}
                {o.lastCall.duracion ? ` · ${Math.round(o.lastCall.duracion)} s` : ""}
                {o.callTimes?.length
                  ? ` · ${o.callTimes.length} llamada${o.callTimes.length === 1 ? "" : "s"}`
                  : ""}
              </div>
            )}
            {o.nextAt && (
              <div
                className={`inline-flex items-center gap-1 text-xs ${o.due ? "font-medium text-amber-700 dark:text-amber-400" : "text-zinc-500"}`}
              >
                <CalendarClock className="size-3" /> Próxima gestión: {relative(o.nextAt)}
              </div>
            )}
            <div className="text-xs text-zinc-500">
              {o.lastNoticeAt
                ? `Último aviso automático: ${when(o.lastNoticeAt)} · ${o.notices} enviado${o.notices === 1 ? "" : "s"}`
                : "Sin avisos automáticos"}
            </div>
          </div>
        </div>

        {/* Acciones: Enviar WhatsApp y debajo las de siempre */}
        <div className="flex flex-wrap gap-1.5 lg:flex-col">
          <a
            href={waWebLink(o)}
            target="_blank"
            rel="noreferrer"
            onClick={() => {
              // Queda registrado como gestión (quién y cuándo), visible para todo el equipo.
              quick("whatsapp", "mensaje_enviado").catch((e) => setError(errorMessage(e)));
            }}
            title="Abre WhatsApp Web con el mensaje de retiro y el mapa de la agencia; queda registrado como gestión"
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
          <a
            href={`tel:+${waNumber(o)}`}
            className="btn-ghost btn-sm"
            title="Llama y abre el registro de la llamada"
            onClick={() => setEditing("llamada")}
          >
            <Phone className="size-3.5" /> Llamar
          </a>
          {canCall && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={busy}
              onClick={aiCall}
              title="El agente de voz llama al cliente y anota qué día retira"
            >
              <Bot className="size-3.5" /> Llamar con IA
            </button>
          )}
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => setEditing((v) => (v ? null : "llamada"))}
          >
            <NotebookPen className="size-3.5" /> Registrar gestión
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            aria-pressed={history}
            onClick={() => setHistory((v) => !v)}
          >
            <History className="size-3.5" /> Historial
          </button>
        </div>
      </div>
      {o.waiting?.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm dark:border-amber-800 dark:bg-amber-950">
          <PackageOpen className="size-4 shrink-0" />
          <span>
            {o.waiting.length === 1
              ? "Hay un pedido nuevo"
              : `Hay ${o.waiting.length} pedidos nuevos`}{" "}
            del mismo producto para esta agencia
            {o.waiting.some((w) => w.transfer) ? " o la provincia (con traslado)" : ""}: dale este
            paquete y no se devuelve.
          </span>
          {o.waiting.map((w) => (
            <button
              key={w.orderId}
              type="button"
              className="btn btn-sm"
              disabled={busy || giving !== null}
              onClick={() => setGiving(w)}
              title={`Pedido del ${shortDate(w.createdAt)} · $${Number(w.total).toFixed(2)}${w.transfer ? ` · hay que trasladarlo a ${w.agencyName}` : ""}`}
            >
              Dárselo a {w.name}
              {w.transfer ? ` (traslado a ${w.agencyName})` : ""}
            </button>
          ))}
          {giving && (
            <div className="w-full">
              <ReassignConfirm
                from={o.name}
                to={giving.name}
                guia={o.trackingCode}
                guideTotal={o.total}
                orderTotal={giving.total}
                notifyDefault={notifyPreviousDefault}
                extrasDiffer={giving.extrasDiffer}
                transferTo={giving.transfer ? (giving.agencyName ?? "su agencia") : undefined}
                busy={busy}
                onConfirm={(notify) => giveTo(giving, notify)}
                onCancel={() => setGiving(null)}
              />
            </div>
          )}
        </div>
      ) : null}
      {note && <p className="mt-2 text-sm text-brand-700 dark:text-brand-400">{note}</p>}
      <ErrorText>{error}</ErrorText>
      {editing && (
        <FollowupForm
          key={editing}
          orderId={o.id}
          initialChannel={editing}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setVersion((v) => v + 1);
            onChange();
          }}
        />
      )}
      {history && (
        <div className="mt-3 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
          <div className="mb-2 text-xs font-medium text-zinc-500">Historial de la gestión</div>
          <FollowupTimeline orderId={o.id} version={version} />
        </div>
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
  const [data, setData] = useState<{
    summary: Summary;
    orders: AgencyOrder[];
    notifyPreviousDefault?: boolean;
  } | null>(null);
  const [error, setError] = useState("");
  /** Resultado de la última reasignación de un paquete. */
  const [notice, setNotice] = useState("");
  /** «Para hoy» primero: lo que el equipo tiene que gestionar en el día. */
  const [filter, setFilter] = useState<PickupStatus | "todos" | "hoy">("hoy");
  /** Filtro por la última llamada con IA (solo si las llamadas están conectadas). */
  const [callFilter, setCallFilter] = useState<CallState | "todas">("todas");
  /** Llamadas con IA conectadas (muestra «Llamar con IA» en cada fila). */
  const [canCall, setCanCall] = useState(false);
  useEffect(() => {
    api<{ ready: boolean }>("/api/calls/status")
      .then((r) => setCanCall(r.ready))
      .catch(() => setCanCall(false));
  }, []);

  const load = useCallback(() => {
    api<{ summary: Summary; orders: AgencyOrder[]; notifyPreviousDefault?: boolean }>(
      "/api/orders/agency",
    )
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
  const byFilter =
    filter === "todos"
      ? orders
      : filter === "hoy"
        ? // Urgentes primero: los que se devuelven antes.
          orders
            .filter((o) => o.due)
            .sort((a, b) => (a.left ?? 99) - (b.left ?? 99) || (b.days ?? 0) - (a.days ?? 0))
        : orders.filter((o) => o.status === filter);
  const shown = byFilter.filter(
    (o) =>
      (callFilter === "todas" || callState(o) === callFilter) &&
      (!needle ||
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
          .includes(needle)),
  );

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="En agencia" value={String(summary.total)} />
        <Stat
          label="Para gestionar hoy"
          value={String(summary.dueToday ?? 0)}
          tone={summary.dueToday ? "text-amber-600 dark:text-amber-400" : ""}
        />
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
        <Stat
          label="Valor por cobrar"
          value={`$${summary.toCollect}`}
          extra={
            summary.profitToCollect != null && (
              <Profit
                value={
                  summary.profitMissing && Number(summary.profitToCollect) === 0
                    ? null
                    : Number(summary.profitToCollect)
                }
                missing={Number(summary.profitToCollect) === 0 ? 0 : (summary.profitMissing ?? 0)}
              />
            )
          }
        />
      </div>
      <p className="text-xs text-zinc-500">
        {filter === "hoy"
          ? "Para hoy: los que nadie gestionó hoy o tienen la gestión agendada para hoy, del más urgente al menos. "
          : "Del que lleva más días al más reciente. "}{" "}
        La agencia devuelve el paquete a los {summary.returnDays} días de haber llegado.
      </p>
      <div className="flex flex-wrap gap-1.5">
        {(["hoy", "todos", ...(Object.keys(PICKUP_STATUS) as PickupStatus[])] as const).map((s) => (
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
            {s === "hoy"
              ? `Para hoy ${orders.filter((o) => o.due).length}`
              : s === "todos"
                ? `Todos ${orders.length}`
                : `${PICKUP_STATUS[s]} ${count(s)}`}
          </button>
        ))}
      </div>
      {(canCall || orders.some((o) => o.lastCall)) && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-zinc-500">Llamadas con IA:</span>
          {(["todas", ...(Object.keys(CALL_STATE) as CallState[])] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={callFilter === s}
              onClick={() => setCallFilter(s)}
              className={`rounded-full px-3 py-1 text-xs ${
                callFilter === s
                  ? "bg-brand-600 text-brand-ink"
                  : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {s === "todas"
                ? "Todas"
                : `${CALL_STATE[s]} ${byFilter.filter((o) => callState(o) === s).length}`}
            </button>
          ))}
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      {notice && (
        <div className="flex items-start justify-between gap-3 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100">
          <p>{notice}</p>
          <button
            type="button"
            className="btn-ghost btn-sm"
            aria-label="Cerrar"
            onClick={() => setNotice("")}
          >
            ✕
          </button>
        </div>
      )}
      <Transfers version={version} onChange={load} onNotice={setNotice} />
      {shown.length === 0 ? (
        <p className="card text-sm text-zinc-500">
          {orders.length === 0
            ? "No hay pedidos esperando en agencia."
            : needle
              ? "Ningún pedido en agencia coincide con la búsqueda."
              : filter === "hoy"
                ? "Nada pendiente para hoy: todos los pedidos en agencia ya se gestionaron o tienen la próxima gestión agendada."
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
              onChange={load}
              onOpen={onOpen}
              canCall={canCall}
              notifyPreviousDefault={data?.notifyPreviousDefault}
              onNotice={setNotice}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
