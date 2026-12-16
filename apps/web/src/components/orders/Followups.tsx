"use client";
/**
 * Gestión del retiro en agencia: registrar cada intento (llamada, WhatsApp, agencia) con su
 * resultado y la próxima gestión, y ver el historial de quién hizo qué. Se usa en «En agencia»
 * y en la ficha del cliente de la conversación.
 */
import {
  FOLLOWUP_CHANNEL,
  FOLLOWUP_RESULT,
  type FollowupChannel,
  type FollowupResult,
} from "@chatea/shared";
import { Bot, Clock, MessageCircle, Phone, Store, UserRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

export type FollowupEntry = {
  at: string;
  source: string;
  kind: "gestion" | "aviso" | "estado";
  channel: FollowupChannel | null;
  result: FollowupResult | null;
  byName: string | null;
  message: string;
  nextAt: string | null;
};

const CHANNEL_ICON: Record<FollowupChannel, typeof Phone> = {
  llamada: Phone,
  whatsapp: MessageCircle,
  agencia: Store,
  otro: UserRound,
};

/** Resultados que se ofrecen según el canal (a la agencia no se le pregunta si retira). */
const RESULTS: Record<FollowupChannel, FollowupResult[]> = {
  llamada: ["retira", "mas_dias", "no_contesta", "numero_errado", "ya_retiro", "no_quiere"],
  whatsapp: ["mensaje_enviado", "retira", "mas_dias", "ya_retiro", "no_quiere"],
  agencia: ["mensaje_enviado", "ya_retiro"],
  otro: ["retira", "mas_dias", "no_contesta", "ya_retiro", "no_quiere"],
};

/** AAAA-MM-DD de hoy + n días (hora local del navegador). */
function dayPlus(n: number) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** Próxima gestión a una hora del día local → ISO. */
const at = (day: string, time: string) => new Date(`${day}T${time}`).toISOString();

const NEXT = [
  { key: "manana", label: "Mañana", value: () => at(dayPlus(1), "10:00") },
  { key: "2dias", label: "En 2 días", value: () => at(dayPlus(2), "10:00") },
  { key: "elegir", label: "Elegir…", value: () => null },
  { key: "no", label: "Sin agendar", value: () => null },
] as const;

export function FollowupForm({
  orderId,
  initialChannel = "llamada",
  initialResult,
  onSaved,
  onCancel,
}: {
  orderId: string;
  initialChannel?: FollowupChannel;
  initialResult?: FollowupResult;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [channel, setChannel] = useState<FollowupChannel>(initialChannel);
  const [result, setResult] = useState<FollowupResult | null>(initialResult ?? null);
  const [note, setNote] = useState("");
  const [promisedFor, setPromisedFor] = useState("");
  const [next, setNext] = useState<(typeof NEXT)[number]["key"]>("manana");
  const [nextDay, setNextDay] = useState(dayPlus(1));
  const [nextTime, setNextTime] = useState("10:00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const done = result === "ya_retiro" || result === "no_quiere";
  const promises = result === "retira" || result === "mas_dias";

  async function save() {
    if (!result) return setError("Elige qué pasó.");
    setBusy(true);
    setError("");
    try {
      await api(`/api/orders/${orderId}/followups`, {
        method: "POST",
        body: {
          channel,
          result,
          note,
          promisedFor: promises && promisedFor ? promisedFor : null,
          nextAt: done
            ? null
            : next === "elegir"
              ? at(nextDay, nextTime)
              : (NEXT.find((n) => n.key === next)?.value() ?? null),
        },
      });
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  const chip = (on: boolean) =>
    `rounded-full px-3 py-1 text-xs ${
      on
        ? "bg-brand-600 text-brand-ink"
        : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
    }`;

  return (
    <div className="mt-3 space-y-3 rounded-xl border border-zinc-200 p-3 text-sm dark:border-zinc-800">
      <div>
        <div className="label">¿Por dónde?</div>
        <div className="flex flex-wrap gap-1.5">
          {(Object.keys(FOLLOWUP_CHANNEL) as FollowupChannel[]).map((c) => {
            const Icon = CHANNEL_ICON[c];
            return (
              <button
                key={c}
                type="button"
                aria-pressed={channel === c}
                className={`${chip(channel === c)} inline-flex items-center gap-1`}
                onClick={() => {
                  setChannel(c);
                  if (result && !RESULTS[c].includes(result)) setResult(null);
                }}
              >
                <Icon className="size-3" /> {FOLLOWUP_CHANNEL[c]}
              </button>
            );
          })}
        </div>
      </div>
      <div>
        <div className="label">¿Qué pasó?</div>
        <div className="flex flex-wrap gap-1.5">
          {RESULTS[channel].map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={result === r}
              className={chip(result === r)}
              onClick={() => setResult(r)}
            >
              {FOLLOWUP_RESULT[r]}
            </button>
          ))}
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
        {promises && (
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
        <label className={`block ${promises ? "" : "sm:col-span-2"}`}>
          <span className="label">Nota</span>
          <input
            className="input"
            placeholder="Ej. retira su hermano, pidió que le llamen en la tarde…"
            value={note}
            maxLength={300}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </div>
      {!done && (
        <div>
          <div className="label">Próxima gestión</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {NEXT.map((n) => (
              <button
                key={n.key}
                type="button"
                aria-pressed={next === n.key}
                className={chip(next === n.key)}
                onClick={() => setNext(n.key)}
              >
                {n.label}
              </button>
            ))}
            {next === "elegir" && (
              <>
                <input
                  className="input h-8 w-auto"
                  type="date"
                  value={nextDay}
                  onChange={(e) => setNextDay(e.target.value)}
                />
                <input
                  className="input h-8 w-auto"
                  type="time"
                  value={nextTime}
                  onChange={(e) => setNextTime(e.target.value)}
                />
              </>
            )}
          </div>
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={save}>
          {busy ? "Guardando…" : "Registrar gestión"}
        </button>
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

const when = (d: string) =>
  new Intl.DateTimeFormat("es", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(d));

/** Historial de la gestión del retiro: quién hizo qué, avisos automáticos y la llegada. */
export function FollowupTimeline({
  orderId,
  version = 0,
  limit,
}: {
  orderId: string;
  /** Cambia cuando se registra una gestión nueva. */
  version?: number;
  limit?: number;
}) {
  const [items, setItems] = useState<FollowupEntry[] | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(
    () =>
      api<{ items: FollowupEntry[] }>(`/api/orders/${orderId}/followups`)
        .then((r) => setItems(r.items))
        .catch(() => setItems([])),
    [orderId],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: version fuerza la recarga
  useEffect(() => {
    load();
  }, [load, version]);
  if (!items) return <p className="text-xs text-zinc-500">Cargando historial…</p>;
  if (!items.length) return <p className="text-xs text-zinc-500">Sin gestiones todavía.</p>;
  const shown = limit && !all ? items.slice(0, limit) : items;
  return (
    <div>
      <ol className="space-y-1.5 border-l border-zinc-200 pl-3 dark:border-zinc-800">
        {shown.map((e) => {
          const Icon =
            e.kind === "gestion" && e.channel
              ? CHANNEL_ICON[e.channel]
              : e.source === "ia" || e.kind === "aviso"
                ? Bot
                : Clock;
          return (
            <li key={`${e.at}-${e.message}`} className="relative text-xs">
              <span className="absolute -left-[1.15rem] top-0.5 grid size-3.5 place-items-center rounded-full bg-white text-zinc-500 dark:bg-zinc-950">
                <Icon className="size-3" />
              </span>
              <span className="text-zinc-500">{when(e.at)}</span>
              <span className="block text-zinc-800 dark:text-zinc-200">
                {e.kind === "aviso"
                  ? `Aviso automático: ${e.message}`
                  : e.kind === "estado"
                    ? "Llegó a la agencia (Dropi)"
                    : e.message}
              </span>
              {e.nextAt && (
                <span className="block text-zinc-500">Próxima gestión: {when(e.nextAt)}</span>
              )}
            </li>
          );
        })}
      </ol>
      {limit && items.length > limit && (
        <button
          type="button"
          className="mt-1 text-xs text-brand-700 hover:underline dark:text-brand-400"
          onClick={() => setAll((v) => !v)}
        >
          {all ? "Ver menos" : `Ver todo (${items.length})`}
        </button>
      )}
    </div>
  );
}
