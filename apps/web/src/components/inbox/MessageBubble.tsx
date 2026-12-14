"use client";
import {
  AlertCircle,
  Ban,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  ExternalLink,
  FileText,
  LayoutTemplate,
  MapPin,
  Megaphone,
  Pencil,
  Reply,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Linkify } from "./Linkify";
import type { Message, TeamMember } from "./types";

/** WhatsApp deja editar 15 min y eliminar para todos ~2 días (igual que el API). */
const EDIT_WINDOW_MS = 15 * 60_000;
const DELETE_WINDOW_MS = 48 * 3600_000;

export const isDeletedMessage = (m: Message) => Boolean(m.data?.deletedAt);

/** Qué se puede hacer con un mensaje: responder (citar), editar o eliminar. */
export function messageActions(m: Message, qr: boolean, now = Date.now()) {
  const deleted = isDeletedMessage(m);
  const sent = Boolean(m.waMessageId) && m.status !== "fallido";
  const age = now - Date.parse(m.sentAt);
  const out = m.direction === "out";
  return {
    reply: !deleted && sent && m.type !== "reaction" && m.type !== "unsupported",
    edit: out && !deleted && sent && qr && m.type === "text" && age <= EDIT_WINDOW_MS,
    // Por QR se elimina para todos; uno que falló se quita de la bandeja en cualquier canal.
    remove: out && !deleted && (sent ? qr && age <= DELETE_WINDOW_MS : true),
  };
}

/** Texto corto de un mensaje para la cita (o la barra «Respondiendo a…»). */
export function quoteText(q: { type: string; body: string }) {
  if (q.body) return q.body;
  const label: Record<string, string> = {
    image: "📷 Foto",
    video: "🎥 Video",
    audio: "🎤 Audio",
    document: "📄 Documento",
    sticker: "Sticker",
    location: "📍 Ubicación",
  };
  return label[q.type] ?? "Mensaje";
}

function mediaSrc(m: Message) {
  // Entrante: se baja de Meta a través del API. Saliente: la URL pública con la que se envió.
  return m.direction === "in" ? `/api/messages/${m.id}/media` : (m.media?.url ?? "");
}

/** Estado del envío como en WhatsApp: reloj, ✓, ✓✓ y ✓✓ azul al leerse. */
function Ticks({ status }: { status: string }) {
  if (status === "pendiente") return <Clock className="size-3.5" aria-label="Enviando" />;
  if (status === "fallido")
    return <AlertCircle className="size-3.5 text-red-600" aria-label="No se envió" />;
  if (status === "leido")
    return <CheckCheck className="size-3.5 text-sky-500" aria-label="Leído" />;
  if (status === "entregado") return <CheckCheck className="size-3.5" aria-label="Entregado" />;
  return <Check className="size-3.5" aria-label="Enviado" />;
}

function Body({ m }: { m: Message }) {
  const src = mediaSrc(m);
  switch (m.type) {
    case "image":
    case "sticker":
      return (
        <>
          <a href={src} target="_blank" rel="noreferrer" className="block">
            {/* biome-ignore lint/performance/noImgElement: media de WhatsApp servida por el API */}
            <img
              src={src}
              alt={m.body || "Imagen"}
              className={`rounded-xl ${m.type === "sticker" ? "h-28 w-28" : "max-h-72 max-w-full"} object-contain`}
            />
          </a>
          {m.body && (
            <p className="mt-1.5 whitespace-pre-wrap">
              <Linkify text={m.body} />
            </p>
          )}
        </>
      );
    case "video":
      return (
        <>
          {/* biome-ignore lint/a11y/useMediaCaption: videos de clientes sin subtítulos */}
          <video src={src} controls className="max-h-72 max-w-full rounded-xl" />
          {m.body && (
            <p className="mt-1.5 whitespace-pre-wrap">
              <Linkify text={m.body} />
            </p>
          )}
        </>
      );
    case "audio":
      return (
        <>
          {/* biome-ignore lint/a11y/useMediaCaption: notas de voz */}
          <audio src={src} controls className="h-10 max-w-full" />
          {typeof m.data?.transcript === "string" && m.data.transcript ? (
            <p className="mt-1 whitespace-pre-wrap text-sm italic opacity-80">
              «{m.data.transcript}»
            </p>
          ) : m.data?.transcriptError ? (
            <p className="mt-1 text-xs opacity-70">No se pudo transcribir</p>
          ) : null}
        </>
      );
    case "document":
      return (
        <a
          href={src}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-2 rounded-xl bg-black/5 px-3 py-2 hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15"
        >
          <FileText className="size-5 shrink-0 opacity-70" />
          <span className="min-w-0">
            <span className="block truncate font-medium">{m.media?.filename || "Documento"}</span>
            {m.body && <span className="block truncate text-xs opacity-70">{m.body}</span>}
          </span>
        </a>
      );
    case "location": {
      const lat = m.data?.latitude;
      const lng = m.data?.longitude;
      return (
        <a
          href={`https://maps.google.com/?q=${lat},${lng}`}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-2 underline-offset-2 hover:underline"
        >
          <MapPin className="size-4 shrink-0" />
          {m.body || "Ubicación"}
        </a>
      );
    }
    case "template":
      return (
        <>
          <div className="mb-1 flex items-center gap-1 text-xs opacity-70">
            <LayoutTemplate className="size-3.5" />
            Plantilla {(m.data?.template as { name?: string })?.name}
          </div>
          <p className="whitespace-pre-wrap">
            <Linkify text={m.body} />
          </p>
        </>
      );
    case "reaction":
      return <span className="text-2xl">{m.body}</span>;
    case "unsupported":
      return <span className="italic opacity-70">Mensaje no soportado por WhatsApp Cloud API</span>;
    default:
      return (
        <p className="whitespace-pre-wrap break-words">
          <Linkify text={m.body} />
        </p>
      );
  }
}

/**
 * Burbuja de chat. `first` = primera de un grupo del mismo remitente: lleva la «colita»
 * (esquina recta) y el autor; las siguientes van pegadas.
 */
/** Menú de la burbuja (flecha arriba a la derecha, como en WhatsApp). */
function BubbleMenu({
  actions,
  onReply,
  onEdit,
  onDelete,
}: {
  actions: ReturnType<typeof messageActions>;
  onReply?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const [open, setOpen] = useState(false);
  /** Cerca del borde de abajo el menú se abre hacia arriba (no queda cortado). */
  const [up, setUp] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const items = [
    actions.reply && onReply && { label: "Responder", icon: Reply, run: onReply },
    actions.edit && onEdit && { label: "Editar", icon: Pencil, run: onEdit },
    actions.remove && onDelete && { label: "Eliminar", icon: Trash2, run: onDelete, danger: true },
  ].filter(Boolean) as { label: string; icon: typeof Reply; run: () => void; danger?: boolean }[];
  if (!items.length) return null;
  return (
    <div ref={box} className="absolute top-1 right-1 z-10">
      <button
        type="button"
        aria-label="Opciones del mensaje"
        aria-expanded={open}
        onClick={() => {
          // Borde de abajo del hilo con scroll (encima del cuadro de escribir).
          const r = box.current?.getBoundingClientRect();
          const limit =
            box.current?.closest(".overflow-y-auto")?.getBoundingClientRect().bottom ??
            window.innerHeight;
          setUp(Boolean(r && r.bottom > limit - 130));
          setOpen(!open);
        }}
        className={`grid size-6 place-items-center rounded-full bg-white/90 text-zinc-600 shadow-sm transition-opacity hover:text-zinc-900 focus-visible:opacity-100 dark:bg-zinc-800/90 dark:text-zinc-300 ${
          open ? "opacity-100" : "opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100"
        }`}
      >
        <ChevronDown className="size-4" />
      </button>
      {open && (
        <div
          role="menu"
          className={`absolute right-0 ${up ? "bottom-7" : "top-7"} min-w-36 rounded-xl border border-zinc-200 bg-white p-1 text-sm shadow-xl dark:border-zinc-800 dark:bg-zinc-900`}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                it.run();
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                it.danger ? "text-red-600 dark:text-red-400" : ""
              }`}
            >
              <it.icon className="size-4" />
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Cita dentro de la burbuja: el mensaje al que responde. */
function QuotedBlock({
  q,
  onJump,
}: {
  q: NonNullable<Message["quoted"]>;
  onJump?: (id: string) => void;
}) {
  const who = q.direction === "in" ? "Cliente" : q.author === "ia" ? "IA" : "Tú";
  return (
    <button
      type="button"
      onClick={() => onJump?.(q.id)}
      className="mb-1 block w-full rounded-lg border-l-4 border-brand-500 bg-black/5 px-2 py-1 text-left text-xs hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/15"
    >
      <span className="block font-semibold text-brand-700 dark:text-brand-300">{who}</span>
      <span className="line-clamp-2 opacity-80">
        {q.deleted ? "Mensaje eliminado" : quoteText(q)}
      </span>
    </button>
  );
}

export function MessageBubble({
  m,
  team,
  first = true,
  qr = false,
  onReply,
  onEdit,
  onDelete,
  onJump,
}: {
  m: Message;
  team: TeamMember[];
  first?: boolean;
  /** Canal por QR: permite editar y eliminar para todos. */
  qr?: boolean;
  onReply?: (m: Message) => void;
  onEdit?: (m: Message) => void;
  onDelete?: (m: Message) => void;
  /** Ir al mensaje citado. */
  onJump?: (id: string) => void;
}) {
  const out = m.direction === "out";
  const deleted = isDeletedMessage(m);
  const edited = Boolean(m.data?.editedAt);
  const actions = messageActions(m, qr);
  const author =
    m.author === "humano"
      ? (team.find((t) => t.id === m.authorUserId)?.name ?? "Equipo")
      : m.author === "ia"
        ? "IA"
        : m.author === "sistema"
          ? "Aviso automático"
          : null;
  const ref = m.data?.referral as AdReferralData | undefined;
  const failed = m.status === "fallido";
  const tone = out
    ? failed
      ? "border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950"
      : "border-brand-100 bg-brand-50 dark:border-brand-900 dark:bg-brand-950"
    : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900";
  const tail = first ? (out ? "rounded-tr-md" : "rounded-tl-md") : "";
  return (
    <div
      id={`msg-${m.id}`}
      className={`flex ${out ? "justify-end" : "justify-start"} ${first ? "mt-3" : "mt-0.5"}`}
    >
      <div
        className={`group relative max-w-[85%] rounded-2xl border px-3 pt-2 pb-1.5 text-[14px] leading-snug shadow-sm sm:max-w-[68%] ${tone} ${tail}`}
      >
        <BubbleMenu
          actions={actions}
          onReply={onReply && (() => onReply(m))}
          onEdit={onEdit && (() => onEdit(m))}
          onDelete={onDelete && (() => onDelete(m))}
        />
        {ref && <AdCard r={ref} />}
        {author && first && (
          <div
            className={`mb-0.5 flex items-center gap-1 text-[11px] font-semibold ${
              m.author === "ia" ? "text-brand-700 dark:text-brand-300" : "opacity-60"
            }`}
          >
            {m.author === "ia" && <Bot className="size-3" />}
            {author}
          </div>
        )}
        {m.quoted && !deleted && <QuotedBlock q={m.quoted} onJump={onJump} />}
        {deleted ? (
          <div>
            <p className="flex items-center gap-1.5 italic opacity-70">
              <Ban className="size-3.5" />
              {m.waMessageId && m.status !== "fallido"
                ? "Eliminaste este mensaje"
                : "Mensaje no enviado, quitado"}
            </p>
            {(m.body || m.type !== "text") && (
              <p className="mt-0.5 text-xs line-through opacity-50">Decía: {quoteText(m)}</p>
            )}
          </div>
        ) : (
          <Body m={m} />
        )}
        <div className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] tabular-nums opacity-60">
          {edited && !deleted && <span>Editado ·</span>}
          {fechaHora(m.sentAt)}
          {out && <Ticks status={m.status} />}
        </div>
        {failed && m.error && !deleted && (
          <div className="mt-1 text-xs text-red-700 dark:text-red-300">
            {m.error.title}
            {m.error.detail ? `: ${m.error.detail}` : ""}
          </div>
        )}
      </div>
    </div>
  );
}

/** Datos del anuncio de clic a WhatsApp por el que llegó el cliente (referral de Meta). */
type AdReferralData = {
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  headline?: string;
  body?: string;
  mediaType?: string;
  imageUrl?: string;
  videoUrl?: string;
  thumbnailUrl?: string;
};

/** Facebook o Instagram según el enlace del anuncio; si no se sabe, «Meta». */
function adSource(r: AdReferralData) {
  const url = (r.sourceUrl ?? "").toLowerCase();
  const red = /instagram\.com|instagr\.am/.test(url)
    ? "Instagram"
    : /facebook\.com|fb\.me|fb\.com|fb\.watch/.test(url)
      ? "Facebook"
      : "Meta";
  const tipo = r.sourceType === "post" ? "Publicación" : "Anuncio";
  return `${tipo} de ${red}`;
}

const safeUrl = (u?: string) => (u && /^https:\/\//i.test(u) ? u : undefined);

/** Tarjeta del anuncio: fuente, titular, texto, video o imagen y botón para abrirlo. */
function AdCard({ r }: { r: AdReferralData }) {
  const link = safeUrl(r.sourceUrl);
  const video = safeUrl(r.videoUrl);
  const image = safeUrl(r.imageUrl) ?? safeUrl(r.thumbnailUrl);
  return (
    <div className="mb-2 space-y-1.5 rounded-xl bg-violet-50 p-2 text-xs text-violet-900 dark:bg-violet-950 dark:text-violet-200">
      <div className="flex items-center gap-1.5 font-semibold">
        <Megaphone className="size-3.5 shrink-0" />
        <span>Desde un anuncio</span>
        <span className="font-normal opacity-75">
          · {adSource(r)}
          {r.sourceId ? ` · #${r.sourceId}` : ""}
        </span>
      </div>
      {r.headline && <p className="font-medium">{r.headline}</p>}
      {r.body && <p className="line-clamp-3 whitespace-pre-wrap opacity-80">{r.body}</p>}
      {video ? (
        // biome-ignore lint/a11y/useMediaCaption: video del anuncio de Meta, sin subtítulos
        <video
          src={video}
          poster={safeUrl(r.thumbnailUrl)}
          controls
          preload="none"
          className="max-h-56 w-full rounded-lg bg-black object-contain"
        />
      ) : image ? (
        // biome-ignore lint/performance/noImgElement: imagen del anuncio servida por Meta
        <img
          src={image}
          alt={r.headline ?? "Imagen del anuncio"}
          className="max-h-56 rounded-lg object-contain"
          loading="lazy"
        />
      ) : null}
      {link && (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-full bg-violet-600 px-2.5 py-1 font-medium text-white hover:bg-violet-700"
        >
          <ExternalLink className="size-3.5" />
          Ver anuncio
        </a>
      )}
    </div>
  );
}

/**
 * Fecha y hora siempre, aunque sea de hoy: «8/12 - 14:06» (con el año si no es el actual:
 * «28/12/25 - 09:05»). Hora de 24 h.
 */
export function fechaHora(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const otroAnio = d.getFullYear() !== new Date().getFullYear();
  const fecha = `${d.getDate()}/${d.getMonth() + 1}${otroAnio ? `/${String(d.getFullYear()).slice(-2)}` : ""}`;
  const hora = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${fecha} - ${hora}`;
}

/** Nota interna del equipo dentro del hilo (el cliente no la ve). */
export function NoteBubble({ body, author, at }: { body: string; author: string; at: string }) {
  return (
    <div className="mt-3 flex justify-center">
      <div className="max-w-[85%] rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950 shadow-sm sm:max-w-[68%] dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
        <div className="mb-0.5 text-[11px] font-semibold opacity-70">
          Nota interna · {author} · {fechaHora(at)}
        </div>
        <p className="whitespace-pre-wrap">
          <Linkify text={body} />
        </p>
      </div>
    </div>
  );
}
