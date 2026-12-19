"use client";
/**
 * Caja de escritura: «Responder» o «Nota interna» (Alt+R / Alt+N), borrador por conversación,
 * respuestas rápidas con «/», adjuntar con el clip, arrastrando o pegando una imagen (se ve
 * antes de enviar y el texto va como descripción), y si pasaron las 24 h, el envío de una
 * plantilla aprobada. También responde citando un mensaje y edita uno ya enviado (por QR).
 *
 * Notas de voz: 🎤 graba con el micrófono y «Enviar como audio» lee el texto con la voz de la
 * tienda (ElevenLabs). Las dos llegan al cliente como nota de voz (el servidor las convierte a
 * Ogg/OPUS) y se escuchan antes de enviarlas.
 */
import { windowRemainingMs } from "@chatea/shared";
import {
  AudioLines,
  Check,
  Clock,
  FileText,
  LayoutTemplate,
  Lock,
  Mic,
  Paperclip,
  Pencil,
  Plus,
  Reply,
  SendHorizontal,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage, uploadFile } from "@/lib/api";
import { quoteText } from "./MessageBubble";
import type { ConversationDetail, Message, QuickReply, Template, TemplateField } from "./types";

const ACCEPT =
  "image/jpeg,image/png,image/webp,video/mp4,audio/mpeg,audio/ogg,audio/mp4,application/pdf";
const ACCEPTED = ACCEPT.split(",");
/** Límite de WhatsApp: 5 MB las imágenes, 16 MB lo demás. */
const maxBytes = (type: string) => (type.startsWith("image/") ? 5 : 16) * 1024 * 1024;

function sizeLabel(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Lo que se va a enviar (se ve o se escucha antes de mandarlo). */
type Pending =
  | {
      kind: "file";
      file: File;
      /** URL local para la vista previa (imagen, video o audio). */
      url: string | null;
      /** Grabado con el micrófono: el servidor lo convierte a nota de voz. */
      voice: boolean;
    }
  | {
      /** Texto leído por la voz de la tienda; ya está subido. */
      kind: "tts";
      url: string;
      text: string;
      voiceName: string;
    };

/** Una nota de voz más larga no se ve con el botón de reproducir en WhatsApp. */
const MAX_RECORDING_MS = 5 * 60_000;
/** Formatos que graba cada navegador; el servidor los convierte todos a Ogg/OPUS. */
const RECORDING_TYPES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/webm",
];
const RECORDING_EXT: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
};

const clock = (ms: number) => {
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
};

function remaining(lastInboundAt: string | null) {
  const ms = windowRemainingMs(lastInboundAt);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return { ms, label: h ? `${h} h ${m} min` : `${m} min` };
}

const draftKey = (id: string) => `borrador:${id}`;
export function readDraft(id: string) {
  try {
    return localStorage.getItem(draftKey(id)) ?? "";
  } catch {
    return "";
  }
}
function writeDraft(id: string, text: string) {
  try {
    if (text.trim()) localStorage.setItem(draftKey(id), text);
    else localStorage.removeItem(draftKey(id));
  } catch {}
}

/** Respuestas rápidas: listado para elegir y un formulario corto para crear. */
function QuickRepliesPanel({
  items,
  onPick,
  onChange,
  onClose,
}: {
  items: QuickReply[];
  onPick: (q: QuickReply) => void;
  onChange: () => void;
  onClose: () => void;
}) {
  const [shortcut, setShortcut] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="absolute right-0 bottom-full left-0 z-20 mb-2 max-h-96 overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-sm font-semibold">Respuestas rápidas</span>
        <button type="button" className="btn-quiet btn-sm" onClick={onClose}>
          Cerrar
        </button>
      </div>
      {items.length === 0 && (
        <p className="mb-2 text-xs text-zinc-500">
          Guarda textos que repites (precio, envío, garantía…) y úsalos escribiendo «/» en el chat.
        </p>
      )}
      <ul className="space-y-1">
        {items.map((q) => (
          <li key={q.id} className="group flex items-start gap-2">
            <button
              type="button"
              onClick={() => onPick(q)}
              className="min-w-0 flex-1 rounded-xl px-2 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <span className="text-xs font-semibold text-brand-700 dark:text-brand-300">
                /{q.shortcut}
              </span>
              <span className="block truncate text-sm text-zinc-600 dark:text-zinc-400">
                {q.body}
              </span>
            </button>
            <button
              type="button"
              className="btn-quiet btn-icon btn-sm opacity-0 group-hover:opacity-100 focus:opacity-100"
              aria-label={`Borrar /${q.shortcut}`}
              onClick={async () => {
                await api(`/api/quick-replies/${q.id}`, { method: "DELETE" }).catch(() => {});
                onChange();
              }}
            >
              <Trash2 />
            </button>
          </li>
        ))}
      </ul>
      <form
        className="mt-3 space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-800"
        onSubmit={async (e) => {
          e.preventDefault();
          setError("");
          try {
            await api("/api/quick-replies", { method: "POST", body: { shortcut, body } });
            setShortcut("");
            setBody("");
            onChange();
          } catch (err) {
            setError(errorMessage(err));
          }
        }}
      >
        <div className="flex items-center gap-2">
          <span className="text-sm text-zinc-500">/</span>
          <input
            className="input"
            placeholder="atajo (ej. precio)"
            value={shortcut}
            onChange={(e) => setShortcut(e.target.value.replace(/\s+/g, "").toLowerCase())}
            aria-label="Atajo"
            required
          />
        </div>
        <textarea
          className="input min-h-16 resize-y"
          placeholder="Texto que se insertará"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          aria-label="Texto de la respuesta"
          required
        />
        <button type="submit" className="btn-secondary btn-sm">
          <Plus />
          Guardar respuesta
        </button>
        <ErrorText>{error}</ErrorText>
      </form>
    </div>
  );
}

export function Composer({
  conv,
  onSent,
  onNote,
  replyTo = null,
  onCancelReply,
  editing = null,
  onCancelEdit,
}: {
  conv: ConversationDetail;
  onSent: () => void;
  /** Se guardó una nota interna (para refrescar el hilo). */
  onNote?: () => void;
  /** Mensaje que se está respondiendo (cita). */
  replyTo?: Message | null;
  onCancelReply?: () => void;
  /** Mensaje enviado que se está editando. */
  editing?: Message | null;
  onCancelEdit?: () => void;
}) {
  const [mode, setMode] = useState<"reply" | "note">("reply");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [tplId, setTplId] = useState("");
  const [params, setParams] = useState<string[]>([]);
  const [quick, setQuick] = useState<QuickReply[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const [pending, setPending] = useState<Pending | null>(null);
  /** La tienda eligió voz en ElevenLabs («Enviar como audio»). */
  const [voiceOk, setVoiceOk] = useState(false);
  /** Grabación en curso (desde cuándo, y el reloj que se ve). */
  const [rec, setRec] = useState<{ since: number; now: number } | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const discardRec = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const open = conv.windowOpen;
  const win = remaining(conv.lastInboundAt);

  // Borrador por conversación.
  useEffect(() => {
    setText(readDraft(conv.id));
    setMode("reply");
    setError("");
    setPending(null);
  }, [conv.id]);
  // La URL local de la vista previa se libera al quitarla o cambiarla.
  useEffect(() => {
    const url = pending?.kind === "file" ? pending.url : null;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [pending]);

  useEffect(() => {
    api<{ voice?: boolean }>("/api/calls/status")
      .then((r) => setVoiceOk(Boolean(r.voice)))
      .catch(() => setVoiceOk(false));
  }, []);

  // Al cambiar de conversación (o salir) se descarta la grabación en curso.
  useEffect(() => {
    void conv.id;
    return () => {
      discardRec.current = true;
      if (recorder.current?.state === "recording") recorder.current.stop();
    };
  }, [conv.id]);
  // Reloj de la grabación y corte a los 5 minutos.
  const recording = rec !== null;
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => {
      setRec((r) => (r ? { ...r, now: Date.now() } : r));
    }, 250);
    return () => clearInterval(t);
  }, [recording]);
  useEffect(() => {
    if (rec && rec.now - rec.since >= MAX_RECORDING_MS) stopRecording(false);
  });
  /** Borrador que había antes de editar (vuelve al terminar o cancelar). */
  const draftBeforeEdit = useRef<string | null>(null);
  useEffect(() => {
    // Mientras se edita (o justo al terminar) el texto no es el borrador.
    if (mode === "reply" && !editing && draftBeforeEdit.current === null) writeDraft(conv.id, text);
  }, [conv.id, text, mode, editing]);

  // Editar: el texto del mensaje pasa al cuadro; al terminar vuelve el borrador.
  useEffect(() => {
    if (editing) {
      if (draftBeforeEdit.current === null) draftBeforeEdit.current = readDraft(conv.id);
      setMode("reply");
      setPending(null);
      setText(editing.body);
      setError("");
      setTimeout(() => area.current?.focus(), 0);
    } else if (draftBeforeEdit.current !== null) {
      const draft = draftBeforeEdit.current;
      draftBeforeEdit.current = null;
      writeDraft(conv.id, draft);
      setText(draft);
    }
  }, [editing, conv.id]);
  useEffect(() => {
    if (replyTo) {
      setMode("reply");
      setTimeout(() => area.current?.focus(), 0);
    }
  }, [replyTo]);

  const loadQuick = useCallback(() => {
    api<QuickReply[]>("/api/quick-replies")
      .then(setQuick)
      .catch(() => setQuick([]));
  }, []);
  useEffect(loadQuick, [loadQuick]);

  useEffect(() => {
    if (open) return;
    api<Template[]>(`/api/channels/${conv.channelId}/templates`)
      .then((t) => setTemplates(t.filter((x) => x.status === "APPROVED")))
      .catch(() => setTemplates([]));
  }, [open, conv.channelId]);

  // Datos del pedido de esta conversación para llenar las variables de la plantilla.
  const [tplFields, setTplFields] = useState<TemplateField[]>([]);
  useEffect(() => {
    if (open) return;
    setTplFields([]);
    api<{ fields: TemplateField[] }>(`/api/conversations/${conv.id}/template-vars`)
      .then((r) => setTplFields(r.fields))
      .catch(() => setTplFields([]));
  }, [open, conv.id]);

  // Alt+R responder · Alt+N nota interna.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.code === "KeyR") setMode("reply");
      else if (e.code === "KeyN") setMode("note");
      else return;
      e.preventDefault();
      setTimeout(() => area.current?.focus(), 0);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Alto automático del cuadro de texto.
  useEffect(() => {
    void text;
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  // «/atajo» al inicio de una línea abre las coincidencias.
  const slash = useMemo(() => {
    const m = /(^|\n)\/([a-z0-9_-]*)$/i.exec(text);
    if (!m || mode !== "reply") return null;
    const term = (m[2] ?? "").toLowerCase();
    return {
      start: text.length - term.length - 1,
      items: quick.filter((q) => q.shortcut.includes(term) || q.body.toLowerCase().includes(term)),
    };
  }, [text, quick, mode]);
  const slashCount = slash?.items.length ?? 0;
  useEffect(() => {
    void slashCount;
    setSel(0);
  }, [slashCount]);

  function insertQuick(q: QuickReply) {
    const base = slash ? text.slice(0, slash.start) : text;
    setText(`${base}${q.body}`);
    setQuickOpen(false);
    setTimeout(() => area.current?.focus(), 0);
  }

  const tpl = templates.find((t) => t.id === tplId);
  const tplText = tpl?.components.find((c) => c.type.toUpperCase() === "BODY")?.text ?? "";
  const nVars = Math.max(0, ...[...tplText.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));

  async function send(body: object) {
    setBusy(true);
    setError("");
    try {
      const msg = await api<{ status: string; error?: { title?: string; detail?: string } }>(
        `/api/conversations/${conv.id}/messages`,
        { method: "POST", body },
      );
      if (msg.status === "fallido")
        setError(`${msg.error?.title ?? "No se envió"}: ${msg.error?.detail ?? ""}`);
      onSent();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function startRecording() {
    setError("");
    if (!open) {
      setError("Con la ventana de 24 h cerrada solo se pueden enviar plantillas.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Este navegador no permite grabar audio. Prueba con Chrome, Edge o Safari.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError(
        "No se pudo usar el micrófono. Dale permiso al navegador (ícono 🔒 junto a la dirección) y vuelve a intentar.",
      );
      return;
    }
    const mimeType = RECORDING_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    discardRec.current = false;
    mr.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    mr.onstop = () => {
      for (const t of stream.getTracks()) t.stop();
      recorder.current = null;
      setRec(null);
      if (discardRec.current) return;
      const type = mr.mimeType || mimeType || "audio/webm";
      const blob = new Blob(chunks, { type });
      if (blob.size < 2000) {
        setError("La grabación quedó muy corta. Mantén pulsado un poco más.");
        return;
      }
      const ext = RECORDING_EXT[type.split(";")[0] ?? ""] ?? "webm";
      const file = new File([blob], `nota-de-voz.${ext}`, { type });
      setPending({ kind: "file", file, url: URL.createObjectURL(blob), voice: true });
      setTimeout(() => area.current?.focus(), 0);
    };
    recorder.current = mr;
    mr.start(250);
    setPending(null);
    setRec({ since: Date.now(), now: Date.now() });
  }

  /** Termina la grabación: queda para escucharla y enviarla (o se descarta). */
  function stopRecording(discard: boolean) {
    discardRec.current = discard;
    if (recorder.current?.state === "recording") recorder.current.stop();
    else setRec(null);
  }

  /** «Enviar como audio»: la voz de la tienda lee el texto; se escucha antes de enviarlo. */
  async function generateAudio() {
    const body = text.trim();
    if (!body || busy) return;
    if (!open) {
      setError("Con la ventana de 24 h cerrada solo se pueden enviar plantillas.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await api<{ url: string; voiceName: string }>("/api/voice/tts", {
        method: "POST",
        body: { text: body },
      });
      setPending({ kind: "tts", url: r.url, text: body, voiceName: r.voiceName });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  /** Adjunta el archivo y lo muestra; se envía con el botón (o Enter). */
  function pick(file: File) {
    setError("");
    if (!open) {
      setError("Con la ventana de 24 h cerrada solo se pueden enviar plantillas.");
      return;
    }
    if (!ACCEPTED.includes(file.type)) {
      setError("Ese tipo de archivo no se puede enviar por WhatsApp.");
      return;
    }
    if (file.size > maxBytes(file.type)) {
      setError(
        `El archivo pesa ${sizeLabel(file.size)}; WhatsApp acepta hasta ${sizeLabel(maxBytes(file.type))}.`,
      );
      return;
    }
    const preview = /^(image|video|audio)\//.test(file.type);
    setPending({
      kind: "file",
      file,
      url: preview ? URL.createObjectURL(file) : null,
      voice: false,
    });
    setTimeout(() => area.current?.focus(), 0);
  }

  async function submit() {
    const body = text.trim();
    if (busy) return;
    if (pending && mode === "reply") {
      if (pending.kind === "tts" && body !== pending.text) {
        setError("Cambiaste el texto: genera el audio de nuevo o quítalo.");
        return;
      }
      if (await sendPending(pending)) setPending(null);
      return;
    }
    if (!body) return;
    if (mode === "note") {
      setBusy(true);
      setError("");
      try {
        await api(`/api/conversations/${conv.id}/notes`, { method: "POST", body: { body } });
        setText("");
        onNote?.();
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (editing) {
      if (body === editing.body.trim()) return onCancelEdit?.();
      setBusy(true);
      setError("");
      try {
        await api(`/api/messages/${editing.id}`, { method: "PATCH", body: { body } });
        onCancelEdit?.();
        onSent();
      } catch (e) {
        setError(errorMessage(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (await send({ kind: "text", body, ...(replyTo ? { replyTo: replyTo.id } : {}) })) {
      setText("");
      onCancelReply?.();
    }
  }

  async function sendPending(p: Pending) {
    if (!open) {
      setError("Con la ventana de 24 h cerrada solo se pueden enviar plantillas.");
      return false;
    }
    setBusy(true);
    setError("");
    try {
      const up =
        p.kind === "tts"
          ? { url: p.url, kind: "audio" }
          : await uploadFile(p.file, { voice: p.voice });
      // El audio generado ya dice el texto: no se manda aparte.
      const caption = p.kind === "tts" ? "" : text.trim();
      // Los audios no llevan descripción en WhatsApp: el texto se manda aparte.
      const ok = await send({
        kind: "media",
        mediaType: up.kind,
        url: up.url,
        caption: up.kind === "audio" ? undefined : caption || undefined,
        filename: up.kind === "document" && p.kind === "file" ? p.file.name : undefined,
        ...(replyTo ? { replyTo: replyTo.id } : {}),
      });
      if (ok) onCancelReply?.();
      if (ok && up.kind === "audio" && caption) await send({ kind: "text", body: caption });
      if (ok) setText("");
      return ok;
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
      return false;
    }
  }

  const note = mode === "note";
  const tabs = (
    <div className="flex items-center gap-1 text-xs">
      <button
        type="button"
        onClick={() => setMode("reply")}
        className={`rounded-full px-3 py-1 font-semibold ${
          !note
            ? "bg-brand-50 text-brand-800 dark:bg-brand-950 dark:text-brand-200"
            : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        }`}
        title="Alt+R"
      >
        Responder
      </button>
      <button
        type="button"
        onClick={() => setMode("note")}
        className={`flex items-center gap-1 rounded-full px-3 py-1 font-semibold ${
          note
            ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
            : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        }`}
        title="Alt+N"
      >
        <Lock className="size-3" />
        Nota interna
      </button>
      {open && !note && (
        <span
          className={`ml-auto flex items-center gap-1 ${win.ms < 2 * 3600_000 ? "text-amber-600 dark:text-amber-400" : "text-zinc-500"}`}
          title="Ventana de 24 h de WhatsApp"
        >
          <Clock className="size-3" />
          quedan {win.label}
        </span>
      )}
    </div>
  );

  // Ventana cerrada y respondiendo: solo plantillas.
  if (!open && !note) {
    return (
      <div className="space-y-2 border-t border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        {tabs}
        <div className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <LayoutTemplate className="mt-px size-4 shrink-0" />
          Pasaron más de 24 h desde el último mensaje del cliente. WhatsApp solo permite una
          plantilla aprobada para volver a escribirle.
        </div>
        {templates.length === 0 ? (
          <p className="text-sm text-zinc-500">
            No hay plantillas aprobadas. Créalas o sincronízalas en Integraciones → WhatsApp.
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-end gap-2">
              <select
                className="input min-w-0 max-w-sm flex-1"
                aria-label="Plantilla"
                value={tplId}
                onChange={(e) => {
                  setTplId(e.target.value);
                  // Se llenan con los datos del pedido; se pueden editar antes de enviar.
                  setParams(tplFields.map((f) => f.value));
                }}
              >
                <option value="">Elegir plantilla…</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.language})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn"
                disabled={
                  busy || !tpl || params.slice(0, nVars).filter((p) => p?.trim()).length < nVars
                }
                onClick={async () => {
                  if (
                    await send({
                      kind: "template",
                      templateId: tplId,
                      params: params.slice(0, nVars),
                    })
                  ) {
                    setTplId("");
                    setParams([]);
                  }
                }}
              >
                <SendHorizontal />
                Enviar plantilla
              </button>
            </div>
            {nVars > 0 && (
              // Una casilla por variable, con su nombre y el dato del pedido (editable).
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {Array.from({ length: nVars }, (_, k) => k + 1).map((n) => {
                  const label = tplFields[n - 1]?.label ?? `Variable ${n}`;
                  return (
                    <label key={`p-${n}`} className="block min-w-0">
                      <span className="mb-0.5 block text-[11px] text-zinc-500">
                        {`{{${n}}}`} · {label}
                      </span>
                      <input
                        className="input"
                        placeholder={label}
                        aria-label={label}
                        value={params[n - 1] ?? ""}
                        onChange={(e) => {
                          const p = [...params];
                          p[n - 1] = e.target.value;
                          setParams(p);
                        }}
                      />
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {tpl && (
          <p className="rounded-xl bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
            {tplText.replace(/\{\{(\d+)\}\}/g, (w, n) => params[Number(n) - 1] || w)}
          </p>
        )}
        <ErrorText>{error}</ErrorText>
      </div>
    );
  }

  return (
    <section
      aria-label="Escribir"
      className={`relative border-t bg-white p-3 dark:bg-zinc-900 ${
        note ? "border-amber-300 dark:border-amber-800" : "border-zinc-200 dark:border-zinc-800"
      }`}
      onDragOver={(e) => {
        if (note || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (note) return;
        e.preventDefault();
        setDragging(false);
        const f = e.dataTransfer.files?.[0];
        if (f) pick(f);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-1 z-10 grid place-items-center rounded-2xl border-2 border-dashed border-brand-400 bg-brand-50/90 text-sm font-semibold text-brand-800 dark:bg-brand-950/90 dark:text-brand-200">
          Suelta el archivo para adjuntarlo
        </div>
      )}
      {(quickOpen || slashCount > 0) && (
        <div className="relative">
          {quickOpen ? (
            <QuickRepliesPanel
              items={quick}
              onPick={insertQuick}
              onChange={loadQuick}
              onClose={() => setQuickOpen(false)}
            />
          ) : (
            <div
              role="listbox"
              className="absolute right-0 bottom-full left-0 z-20 mb-2 max-h-64 overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-1 shadow-xl dark:border-zinc-800 dark:bg-zinc-900"
            >
              {slash?.items.map((q, i) => (
                <button
                  key={q.id}
                  type="button"
                  role="option"
                  aria-selected={i === sel}
                  onMouseEnter={() => setSel(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertQuick(q);
                  }}
                  className={`block w-full rounded-xl px-3 py-1.5 text-left ${i === sel ? "bg-brand-50 dark:bg-brand-950" : ""}`}
                >
                  <span className="text-xs font-semibold text-brand-700 dark:text-brand-300">
                    /{q.shortcut}
                  </span>
                  <span className="block truncate text-sm text-zinc-600 dark:text-zinc-400">
                    {q.body}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="mb-2">{tabs}</div>
      {!note && (editing || replyTo) && (
        <div className="mb-2 flex items-center gap-2 rounded-xl border-l-4 border-brand-500 bg-zinc-50 px-3 py-2 text-sm dark:bg-zinc-800/60">
          {editing ? (
            <Pencil className="size-4 shrink-0 text-brand-600" />
          ) : (
            <Reply className="size-4 shrink-0 text-brand-600" />
          )}
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-brand-700 dark:text-brand-300">
              {editing
                ? "Editando mensaje"
                : `Respondiendo a ${replyTo?.direction === "in" ? "el cliente" : replyTo?.author === "ia" ? "la IA" : "tu mensaje"}`}
            </div>
            <div className="truncate text-xs text-zinc-600 dark:text-zinc-400">
              {quoteText((editing ?? replyTo) as Message)}
            </div>
          </div>
          <button
            type="button"
            className="btn-quiet btn-icon btn-sm"
            aria-label={editing ? "Cancelar edición" : "Cancelar respuesta"}
            title="Cancelar (Esc)"
            disabled={busy}
            onClick={() => (editing ? onCancelEdit?.() : onCancelReply?.())}
          >
            <X />
          </button>
        </div>
      )}
      {pending?.kind === "tts" && !note && (
        <div className="mb-2 flex items-start gap-3 rounded-2xl border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-950">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
            <AudioLines />
          </span>
          <div className="min-w-0 flex-1 space-y-1 text-sm">
            <div className="font-medium">
              Nota de voz{pending.voiceName ? ` con la voz «${pending.voiceName}»` : ""}
            </div>
            {/* biome-ignore lint/a11y/useMediaCaption: nota de voz generada del texto de abajo */}
            <audio src={pending.url} controls className="h-10 w-full max-w-sm" />
            {text.trim() === pending.text ? (
              <p className="text-xs text-zinc-500">
                Lee el texto de abajo. Escúchala y pulsa enviar; el texto no se manda aparte.
              </p>
            ) : (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Cambiaste el texto.{" "}
                <button
                  type="button"
                  className="font-semibold underline"
                  disabled={busy}
                  onClick={generateAudio}
                >
                  Generar de nuevo
                </button>
              </p>
            )}
          </div>
          <button
            type="button"
            className="btn-quiet btn-icon btn-sm"
            aria-label="Quitar audio"
            title="Quitar (Esc)"
            disabled={busy}
            onClick={() => setPending(null)}
          >
            <X />
          </button>
        </div>
      )}
      {pending?.kind === "file" && !note && (
        <div className="mb-2 flex items-start gap-3 rounded-2xl border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-950">
          {pending.url && pending.file.type.startsWith("image/") ? (
            // biome-ignore lint/performance/noImgElement: vista previa local (blob:), no pasa por next/image
            <img
              src={pending.url}
              alt="Vista previa de la imagen a enviar"
              className="max-h-48 max-w-[60%] rounded-xl object-contain"
            />
          ) : pending.url && pending.file.type.startsWith("video/") ? (
            <video src={pending.url} className="max-h-48 max-w-[60%] rounded-xl" controls muted />
          ) : pending.file.type.startsWith("audio/") ? (
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white text-zinc-500 dark:bg-zinc-900">
              <Mic />
            </span>
          ) : (
            <span className="grid size-14 shrink-0 place-items-center rounded-xl bg-white text-zinc-500 dark:bg-zinc-900">
              <FileText />
            </span>
          )}
          <div className="min-w-0 flex-1 text-sm">
            <div className="truncate font-medium">
              {pending.voice ? "Nota de voz" : pending.file.name || "Imagen pegada"}
            </div>
            {pending.url && pending.file.type.startsWith("audio/") ? (
              // biome-ignore lint/a11y/useMediaCaption: grabación del asesor antes de enviarla
              <audio src={pending.url} controls className="my-1 h-10 w-full max-w-sm" />
            ) : (
              <div className="text-xs text-zinc-500">{sizeLabel(pending.file.size)}</div>
            )}
            <p className="mt-1 text-xs text-zinc-500">
              {pending.file.type.startsWith("audio/")
                ? "Lo que escribas se envía como un mensaje aparte."
                : "Lo que escribas abajo va como descripción."}{" "}
              Pulsa enviar cuando esté lista.
            </p>
          </div>
          <button
            type="button"
            className="btn-quiet btn-icon btn-sm"
            aria-label="Quitar archivo"
            title="Quitar (Esc)"
            disabled={busy}
            onClick={() => setPending(null)}
          >
            <X />
          </button>
        </div>
      )}
      {rec && (
        <div className="flex items-center gap-3 rounded-2xl border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950/40">
          <span className="relative flex size-3">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-red-400 opacity-75" />
            <span className="relative inline-flex size-3 rounded-full bg-red-500" />
          </span>
          <span className="text-sm font-medium text-red-800 tabular-nums dark:text-red-200">
            Grabando {clock(rec.now - rec.since)}
          </span>
          <span className="text-xs text-zinc-500">máx. {clock(MAX_RECORDING_MS)}</span>
          <button
            type="button"
            className="btn-quiet btn-icon ml-auto"
            aria-label="Descartar grabación"
            title="Descartar (Esc)"
            onClick={() => stopRecording(true)}
          >
            <Trash2 />
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Terminar grabación"
            onClick={() => stopRecording(false)}
          >
            <Square className="fill-current" />
            Listo
          </button>
        </div>
      )}
      <div className={`flex items-end gap-2 ${rec ? "hidden" : ""}`}>
        {!note && (
          <>
            <button
              type="button"
              className="btn-quiet btn-icon"
              aria-label="Adjuntar archivo"
              title="Adjuntar (o arrastra un archivo)"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip />
            </button>
            {!editing && (
              <button
                type="button"
                className="btn-quiet btn-icon"
                aria-label="Grabar nota de voz"
                title="Grabar nota de voz"
                disabled={busy || Boolean(pending)}
                onClick={startRecording}
              >
                <Mic />
              </button>
            )}
            <button
              type="button"
              className="btn-quiet btn-icon"
              aria-label="Respuestas rápidas"
              title="Respuestas rápidas (escribe «/»)"
              onClick={() => setQuickOpen((o) => !o)}
            >
              <Zap />
            </button>
          </>
        )}
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          accept={ACCEPT}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) pick(f);
            e.target.value = "";
          }}
        />
        <textarea
          ref={area}
          className={`input max-h-44 min-h-10 flex-1 resize-none ${
            note
              ? "border-amber-300 bg-amber-50 focus:border-amber-500 focus:ring-amber-500/15 dark:border-amber-800 dark:bg-amber-950"
              : ""
          }`}
          rows={1}
          placeholder={
            note
              ? "Nota para tu equipo (el cliente no la ve)…"
              : pending?.kind === "file" && pending.file.type.startsWith("audio/")
                ? "Mensaje aparte (opcional)…"
                : pending?.kind === "file"
                  ? "Añade una descripción (opcional)…"
                  : "Escribe un mensaje… «/» para respuestas rápidas"
          }
          aria-label={note ? "Nota interna" : "Mensaje"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const f = [...e.clipboardData.files].find((x) => x.type.startsWith("image/"));
            if (f && !note) {
              e.preventDefault();
              pick(f);
            }
          }}
          onKeyDown={(e) => {
            if (slash && slashCount > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, slashCount - 1));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                const q = slash.items[sel];
                if (q) insertQuick(q);
                return;
              }
            }
            if (e.key === "Escape" && rec) {
              e.preventDefault();
              stopRecording(true);
              return;
            }
            if (e.key === "Escape" && pending) {
              e.preventDefault();
              setPending(null);
              return;
            }
            if (e.key === "Escape" && (editing || replyTo)) {
              e.preventDefault();
              if (editing) onCancelEdit?.();
              else onCancelReply?.();
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {voiceOk && !note && !editing && !pending && text.trim() && (
          <button
            type="button"
            className="btn-secondary btn-icon"
            aria-label="Enviar como audio"
            title="Enviar como audio: la voz de tu tienda lee el mensaje (lo escuchas antes)"
            disabled={busy || text.trim().length > 1000}
            onClick={generateAudio}
          >
            <AudioLines />
          </button>
        )}
        <button
          type="button"
          className={note ? "btn bg-amber-500 hover:bg-amber-600" : "btn btn-icon"}
          disabled={busy || (!text.trim() && !(pending && !note))}
          onClick={submit}
          aria-label={note ? "Guardar nota" : editing ? "Guardar cambio" : "Enviar"}
        >
          {note ? "Guardar nota" : editing ? <Check /> : <SendHorizontal />}
        </button>
      </div>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}
