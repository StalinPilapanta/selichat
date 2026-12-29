"use client";
/**
 * WhatsApp por QR (conexión no oficial): formulario para crear el canal con su aviso de
 * riesgo, y la tarjeta del canal con el código QR, el estado de la conexión y las acciones.
 */
import { QrCode, Smartphone, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type QrState = "conectado" | "conectando" | "desconectado";
type QrInfo = { state: QrState; qr: string | null };

export type QrChannelRow = {
  id: string;
  name: string;
  status: string;
  lastError: string | null;
  lastEventAt: string | null;
};

const RISKS = [
  "No es la conexión oficial de WhatsApp: funciona como WhatsApp Web y WhatsApp puede suspender el número, sobre todo si es nuevo o escribe a personas que no te escribieron primero.",
  "No sirve para envíos masivos ni plantillas. Úsalo para responder a quienes te escriben.",
  "El celular debe seguir con WhatsApp activo y con internet; si lo desvinculas, hay que volver a escanear.",
];

/** Código QR con el estado; consulta cada pocos segundos hasta que se vincula. */
function QrPanel({ id, onConnected }: { id: string; onConnected: () => void }) {
  const [info, setInfo] = useState<QrInfo | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<QrInfo>(`/api/channels/${id}/qr`);
      setInfo(r);
      setError("");
      return r.state;
    } catch (e) {
      setError(errorMessage(e));
      return null;
    }
  }, [id]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const state = await load();
      if (!alive) return;
      if (state === "conectado") onConnected();
      else timer = setTimeout(tick, 5000);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [load, onConnected]);

  if (info?.state === "conectado")
    return <p className="text-sm text-emerald-700 dark:text-emerald-400">Conectado ✓</p>;
  return (
    <div className="flex flex-wrap items-start gap-4">
      <div className="grid size-56 place-items-center rounded-2xl border border-zinc-200 bg-white p-2 dark:border-zinc-800">
        {info?.qr ? (
          // biome-ignore lint/performance/noImgElement: imagen del QR en base64
          <img src={info.qr} alt="Código QR para vincular WhatsApp" className="size-full" />
        ) : (
          <span className="text-sm text-zinc-500">
            {error ? "Sin código" : "Generando código…"}
          </span>
        )}
      </div>
      <ol className="max-w-sm list-decimal space-y-1.5 pl-5 text-sm text-zinc-600 dark:text-zinc-400">
        <li>Abre WhatsApp en el celular del número que quieres conectar.</li>
        <li>
          Entra a <b>Ajustes → Dispositivos vinculados → Vincular un dispositivo</b>.
        </li>
        <li>Escanea este código. Se renueva solo cada pocos segundos.</li>
        <li>Al vincularse, esta pantalla cambia a «Conectado» sin que hagas nada.</li>
      </ol>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** Crear un canal por QR: nombre, aviso de riesgo y luego el código. */
export function QrConnect({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState("");
  const [accept, setAccept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ id: string }>("/api/channels/qr", {
        method: "POST",
        body: { name: name.trim(), acceptRisk: true },
      });
      setCreated(r.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card space-y-4">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
          <QrCode className="size-5" />
        </span>
        <div>
          <h2 className="font-semibold">Conectar con código QR</h2>
          <p className="text-sm text-zinc-500">
            Usa el WhatsApp que ya tienes en tu celular, sin trámite en Meta. El bot responde en ese
            mismo número.
          </p>
        </div>
      </div>
      {created ? (
        <QrPanel id={created} onConnected={onDone} />
      ) : (
        <>
          <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <div className="flex items-center gap-2 font-medium">
              <TriangleAlert className="size-4" /> Antes de conectar
            </div>
            <ul className="list-disc space-y-1 pl-5">
              {RISKS.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
          <label className="block">
            <span className="label">Nombre para identificar este número</span>
            <input
              className="input sm:max-w-sm"
              placeholder="Ej. Ventas principal"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={accept}
              onChange={(e) => setAccept(e.target.checked)}
            />
            Entiendo que es una conexión no oficial y que WhatsApp puede suspender el número.
          </label>
          <ErrorText>{error}</ErrorText>
          <button
            type="button"
            className="btn"
            disabled={busy || !accept || name.trim().length < 2}
            onClick={create}
          >
            {busy ? "Generando código…" : "Mostrar código QR"}
          </button>
        </>
      )}
    </div>
  );
}

/** Tarjeta de un canal ya creado por QR. */
export function QrChannelCard({ ch, onChange }: { ch: QrChannelRow; onChange: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = ch.status === "activo";

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-xl bg-zinc-100 dark:bg-zinc-800">
            <Smartphone className="size-5" />
          </span>
          <div>
            <div className="font-medium">{ch.name}</div>
            <div className="text-xs text-zinc-500">WhatsApp por código QR (no oficial)</div>
          </div>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
            connected
              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
              : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
          }`}
        >
          {connected ? "Conectado" : ch.status === "pendiente" ? "Falta escanear" : "Desconectado"}
        </span>
      </div>
      {!connected && ch.lastError && (
        <p className="text-sm text-amber-700 dark:text-amber-400">{ch.lastError}</p>
      )}
      {!connected && <QrPanel id={ch.id} onConnected={onChange} />}
      {connected && (
        <p className="text-sm text-zinc-500">
          Los mensajes de este número llegan a Conversaciones y el bot responde ahí. Si respondes
          desde tu celular, el bot se pausa en ese chat. En este canal no hay plantillas ni ventana
          de 24 horas.
        </p>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-2">
        {connected && (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              if (confirm("¿Cerrar la sesión de WhatsApp? Los chats se conservan."))
                run(() =>
                  api(`/api/channels/${ch.id}/qr/disconnect`, { method: "POST", body: {} }),
                );
            }}
          >
            Desconectar
          </button>
        )}
        <button
          type="button"
          className="btn-ghost text-red-600"
          disabled={busy}
          onClick={() => {
            if (confirm(`¿Eliminar «${ch.name}»? Sus chats se conservan como historial.`))
              run(() => api(`/api/channels/${ch.id}`, { method: "DELETE" }));
          }}
        >
          Eliminar canal
        </button>
      </div>
    </div>
  );
}
