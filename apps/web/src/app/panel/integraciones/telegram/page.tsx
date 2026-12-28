"use client";
/**
 * Integraciones → Telegram: avisos a uno o varios chats de Telegram — cada venta nueva (IA,
 * tienda web o asesor), cancelaciones, paso a humano, quejas, novedades de envío y el resumen
 * del día. Cada aviso se puede apagar por separado.
 */
import { CheckCircle2, Plus, Search, Send, Trash2, XCircle } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AddonPitch } from "@/components/AddonOffer";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

const ALERTS = [
  {
    key: "ventas",
    label: "Ventas nuevas",
    hint: "Cada pedido de la IA, la tienda web o un asesor.",
  },
  {
    key: "cancelados",
    label: "Pedido cancelado",
    hint: "Un asesor lo canceló, Dropi lo marcó cancelado o venció un apartado.",
  },
  {
    key: "cancelaciones",
    label: "El cliente quiere cancelar",
    hint: "La IA se pausa y te pasa el chat para gestionar la cancelación.",
  },
  {
    key: "humano",
    label: "Chat pasado a un asesor",
    hint: "El cliente pide una persona o la IA no sabe qué responder.",
  },
  { key: "quejas", label: "Quejas y reclamos", hint: "El cliente está molesto o hace un reclamo." },
  {
    key: "retiros",
    label: "Ya retiró, falta Servientrega",
    hint: "El cliente dice que retiró en la agencia (o manda el comprobante) pero Servientrega aún no lo registra. Trae el enlace para escribirle a la agencia.",
  },
  {
    key: "novedades",
    label: "Novedades de envío (Dropi)",
    hint: "Dirección no encontrada, cliente ausente, rechazo… para resolverla a tiempo.",
  },
  {
    key: "resumen",
    label: "Resumen del día (20:00)",
    hint: "Ventas, leads nuevos, chats por atender y novedades abiertas.",
  },
] as const;
type AlertKey = (typeof ALERTS)[number]["key"];
type Alerts = Record<AlertKey, boolean>;
const ALL_ON = Object.fromEntries(ALERTS.map((a) => [a.key, true])) as Alerts;

type Info = {
  connected: boolean;
  enabled: boolean;
  chatIds: string[];
  botName: string | null;
  tokenHint: string | null;
  activatedAt: string | null;
  alerts?: Partial<Alerts>;
  recent: {
    orderId: string;
    tipo?: string;
    ok: boolean;
    message: string;
    createdAt: string;
    customer: string;
    total: string;
    currency: string;
  }[];
};
type Chat = { id: string; name: string; type: string };

const when = (d: string) =>
  new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "short" }).format(new Date(d));

export default function TelegramPage() {
  const [info, setInfo] = useState<Info | null>(null);
  const [token, setToken] = useState("");
  const [chatIds, setChatIds] = useState<string[]>([]);
  const [newChat, setNewChat] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [alerts, setAlerts] = useState<Alerts>(ALL_ON);
  const [found, setFound] = useState<Chat[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const i = await api<Info>("/api/integrations/telegram");
      setInfo(i);
      setChatIds(i.chatIds);
      setEnabled(i.connected ? i.enabled : true);
      setAlerts({ ...ALL_ON, ...i.alerts });
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError("");
    setNote("");
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const addChat = (id: string) => {
    const v = id.trim();
    if (v && !chatIds.includes(v)) setChatIds((c) => [...c, v]);
    setNewChat("");
  };
  /** Chats del formulario, incluido el que se escribió sin pulsar «Agregar». */
  const pending = () => {
    const extra = newChat.trim();
    return extra && !chatIds.includes(extra) ? [...chatIds, extra] : chatIds;
  };
  const nameOf = (id: string) => found?.find((c) => c.id === id)?.name;

  const findChats = () =>
    run("buscar", async () => {
      const r = await api<{ chats: Chat[] }>("/api/integrations/telegram/chats", {
        method: "POST",
        body: token.trim() ? { botToken: token.trim() } : {},
      });
      setFound(r.chats);
      if (!r.chats.length)
        setNote("No hay mensajes nuevos: escríbele /start a tu bot en Telegram y vuelve a buscar.");
    });
  const test = () =>
    run("probar", async () => {
      const r = await api<{ sent: number; errors: string[] }>("/api/integrations/telegram/test", {
        method: "POST",
        body: { ...(token.trim() ? { botToken: token.trim() } : {}), chatIds: pending() },
      });
      setNote(
        `Mensaje de prueba enviado a ${r.sent} chat${r.sent === 1 ? "" : "s"} ✓${
          r.errors.length ? ` · No llegó a: ${r.errors.join(" · ")}` : ""
        }`,
      );
    });
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    run("guardar", async () => {
      const r = await api<{ botName: string; enabled: boolean }>("/api/integrations/telegram", {
        method: "PUT",
        body: {
          ...(token.trim() ? { botToken: token.trim() } : {}),
          chatIds: pending(),
          enabled,
          alerts,
        },
      });
      setToken("");
      setNewChat("");
      await load();
      setNote(
        r.enabled
          ? `Guardado ✓ Los avisos llegarán por Telegram${r.botName ? ` desde @${r.botName}` : ""}.`
          : "Guardado. Los avisos están apagados.",
      );
    });
  };
  const remove = () => {
    if (!confirm("¿Quitar Telegram? Se borra el token y dejan de llegar los avisos.")) return;
    run("quitar", async () => {
      await api("/api/integrations/telegram", { method: "DELETE" });
      setToken("");
      setFound(null);
      await load();
      setNote("Telegram quitado.");
    });
  };

  if (!info) return <ErrorText>{error}</ErrorText>;
  const live = info.connected && info.enabled;
  const canUseBot = Boolean(token.trim()) || info.connected;

  return (
    <>
      <div className="mb-2 text-sm">
        <Link href="/panel/integraciones" className="text-zinc-500 hover:underline">
          ← Integraciones
        </Link>
      </div>
      <PageHeader
        icon={Send}
        title="Telegram: avisos de tu tienda"
        description="Entérate al momento de cada venta y cada pedido cancelado, de los clientes que quieren cancelar o se quejan, de los chats que pasan a un asesor y de las novedades de envío, más un resumen del día."
        actions={
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-medium ${
              live
                ? "bg-brand-100 text-brand-800 dark:bg-brand-900 dark:text-brand-200"
                : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            {live ? "Activo" : info.connected ? "Apagado" : "Sin conectar"}
          </span>
        }
      />
      <AddonPitch addon="telegram" />

      <div className="space-y-6">
        <section className="card space-y-2 text-sm text-zinc-600 dark:text-zinc-300">
          <h2 className="font-medium text-zinc-900 dark:text-zinc-100">Cómo conectarlo</h2>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Usa tu bot de siempre (el del aviso de ventas de Chatea Pro sirve) o crea uno con{" "}
              <b>@BotFather</b> → <code className="text-xs">/newbot</code>, y copia su token.
            </li>
            <li>
              En Telegram, ábrelo y escríbele <code className="text-xs">/start</code> desde la
              cuenta (o el grupo) que recibirá los avisos.
            </li>
            <li>Pega el token, pulsa «Buscar mi chat» (o escribe el chat ID) y guarda.</li>
          </ol>
        </section>

        <form onSubmit={save} className="card space-y-4">
          <label className="block">
            <span className="label">Token del bot</span>
            <input
              className="input"
              type="password"
              autoComplete="off"
              placeholder={
                info.tokenHint
                  ? `Guardado: ${info.tokenHint}${info.botName ? ` (@${info.botName})` : ""} · escribe uno nuevo para cambiarlo`
                  : "123456789:AA…"
              }
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>

          <div className="space-y-2">
            <span className="label">Chats que reciben el aviso</span>
            {chatIds.length > 0 && (
              <ul className="space-y-1">
                {chatIds.map((id) => (
                  <li
                    key={id}
                    className="flex items-center justify-between rounded-lg border border-zinc-200 px-3 py-1.5 text-sm dark:border-zinc-800"
                  >
                    <span className="tabular-nums">
                      {nameOf(id) ? `${nameOf(id)} · ` : ""}
                      {id}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      aria-label={`Quitar el chat ${id}`}
                      onClick={() => setChatIds((c) => c.filter((x) => x !== id))}
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              <input
                className="input min-w-0 flex-1"
                aria-label="Chat ID"
                placeholder="Chat ID (p. ej. 123456789; los grupos empiezan con -)"
                value={newChat}
                onChange={(e) => setNewChat(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addChat(newChat);
                  }
                }}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={!newChat.trim()}
                onClick={() => addChat(newChat)}
              >
                <Plus className="size-4" /> Agregar
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!!busy || !canUseBot}
                onClick={findChats}
              >
                <Search className="size-4" />
                {busy === "buscar" ? "Buscando…" : "Buscar mi chat"}
              </button>
            </div>
            {found && found.length > 0 && (
              <ul className="space-y-1 rounded-lg bg-zinc-50 p-2 text-sm dark:bg-zinc-900">
                {found.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-2">
                    <span>
                      {c.name}{" "}
                      <span className="text-xs text-zinc-500">
                        · {c.type === "private" ? "chat personal" : "grupo"} · {c.id}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      disabled={chatIds.includes(c.id)}
                      onClick={() => addChat(c.id)}
                    >
                      {chatIds.includes(c.id) ? "Agregado" : "Usar este"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Avisos activos
          </label>
          <fieldset className="space-y-2 pl-6" disabled={!enabled}>
            <legend className="sr-only">Qué avisos recibir</legend>
            {ALERTS.map((a) => (
              <label
                key={a.key}
                className={`flex items-start gap-2 text-sm ${enabled ? "" : "opacity-50"}`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={alerts[a.key]}
                  onChange={(e) => setAlerts((v) => ({ ...v, [a.key]: e.target.checked }))}
                />
                <span>
                  {a.label}
                  <span className="block text-xs text-zinc-500">{a.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {info.activatedAt && info.enabled && (
            <p className="text-xs text-zinc-500">
              Activo desde {when(info.activatedAt)}: las ventas anteriores no se avisan.
            </p>
          )}

          <ErrorText>{error}</ErrorText>
          {note && <p className="text-sm text-brand-700 dark:text-brand-400">{note}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn" disabled={!!busy}>
              {busy === "guardar" ? "Guardando…" : "Guardar"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={!!busy || !pending().length || !canUseBot}
              onClick={test}
            >
              <Send className="size-4" />
              {busy === "probar" ? "Enviando…" : "Enviar prueba"}
            </button>
            {info.connected && (
              <button
                type="button"
                className="btn-ghost text-red-600"
                disabled={!!busy}
                onClick={remove}
              >
                Quitar Telegram
              </button>
            )}
          </div>
        </form>

        {info.recent.length > 0 && (
          <section className="card space-y-2">
            <h2 className="font-medium">Últimos avisos</h2>
            <ul className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
              {info.recent.map((r) => (
                <li key={`${r.orderId}-${r.createdAt}`} className="flex items-start gap-2 py-2">
                  {r.ok ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-brand-600" />
                  ) : (
                    <XCircle className="mt-0.5 size-4 shrink-0 text-red-600" />
                  )}
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/panel/pedidos?pedido=${r.orderId}`}
                      className="font-medium hover:underline"
                    >
                      {r.customer || "Pedido"}
                    </Link>{" "}
                    <span className="text-zinc-500">
                      {r.tipo === "novedad" ? " · Novedad" : ""} · {Number(r.total).toFixed(2)}{" "}
                      {r.currency} · {when(r.createdAt)}
                    </span>
                    {!r.ok && <p className="text-xs text-red-600">{r.message}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}
