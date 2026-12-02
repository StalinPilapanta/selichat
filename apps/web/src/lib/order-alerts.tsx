"use client";
/**
 * Avisos del panel en este navegador: pedidos nuevos, mensajes de clientes y conversaciones
 * que la IA pasa a un asesor. Suenan con un tono propio (Web Audio) y, si la pestaña no
 * está a la vista, muestran una notificación de escritorio. Las preferencias son por equipo.
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

type Latest = {
  id: string;
  customer: { nombre?: string; apellido?: string };
  total: string;
  currency: string;
  source: string;
};

type StreamEvent = {
  type: string;
  conversationId?: string;
  messageId?: string;
  reason?: string;
  inbound?: { from: string; preview: string; botActive: boolean };
};

export type MessageAlerts = "todos" | "sin_bot" | "off";
export interface AlertPrefs {
  sound: boolean;
  orders: boolean;
  handoff: boolean;
  messages: MessageAlerts;
}

const DEFAULT_PREFS: AlertPrefs = { sound: true, orders: true, handoff: true, messages: "sin_bot" };
const PREFS_KEY = "selichat:avisos";
const PREFS_EVENT = "selichat:avisos-cambio";
const seenKey = (tenantId: string) => `selichat:ultimoPedido:${tenantId}`;
const supported = () => typeof window !== "undefined" && "Notification" in window;

export function readPrefs(): AlertPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Preferencias de avisos de este navegador (se guardan en localStorage). */
export function useAlertPrefs() {
  const [prefs, setPrefs] = useState<AlertPrefs>(DEFAULT_PREFS);
  useEffect(() => {
    const read = () => setPrefs(readPrefs());
    read();
    window.addEventListener(PREFS_EVENT, read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener(PREFS_EVENT, read);
      window.removeEventListener("storage", read);
    };
  }, []);
  const update = useCallback((patch: Partial<AlertPrefs>) => {
    const next = { ...readPrefs(), ...patch };
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event(PREFS_EVENT));
    if (patch.sound) playChime("mensaje");
  }, []);
  return { prefs, update };
}

// ---------- Sonido ----------

let ctx: AudioContext | null = null;
function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  ctx ??= new Ctor();
  return ctx;
}

/** El navegador solo deja sonar tras un clic o tecla: se "despierta" el audio con el primero. */
function unlockAudioOnGesture() {
  const unlock = () => {
    void audio()?.resume();
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
  return unlock;
}

const TONES = {
  pedido: [784, 988, 1319], // tres notas ascendentes: alegre
  mensaje: [880, 1175], // dos notas cortas
  asesor: [1047, 784, 1047], // insistente: alguien espera a una persona
} as const;

export function playChime(kind: keyof typeof TONES) {
  const a = audio();
  if (!a) return;
  if (a.state === "suspended") void a.resume();
  const start = a.currentTime + 0.02;
  TONES[kind].forEach((freq, i) => {
    const t = start + i * 0.16;
    const osc = a.createOscillator();
    const gain = a.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    osc.connect(gain).connect(a.destination);
    osc.start(t);
    osc.stop(t + 0.32);
  });
}

/** Con varias pestañas abiertas, cada aviso suena y se muestra una sola vez. */
function claim(key: string): boolean {
  const k = `selichat:aviso:${key}`;
  if (localStorage.getItem(k)) return false;
  localStorage.setItem(k, String(Date.now()));
  // Limpieza perezosa de marcas de más de un día.
  if (Math.random() < 0.05)
    for (const name of Object.keys(localStorage))
      if (
        name.startsWith("selichat:aviso:") &&
        Date.now() - Number(localStorage.getItem(name)) > 864e5
      )
        localStorage.removeItem(name);
  return true;
}

const looking = () => document.visibilityState === "visible" && document.hasFocus();

function desktop(title: string, body: string, tag: string, href: string) {
  if (!supported() || Notification.permission !== "granted") return;
  // Si la persona ya está mirando el panel, basta con el sonido.
  if (looking()) return;
  const n = new Notification(title, { body, tag, icon: "/logo-selichat-128.png" });
  n.onclick = () => {
    window.focus();
    window.location.href = href;
  };
}

/** Se monta una vez en el panel; no dibuja nada. */
export function PanelNotifier({ tenantId }: { tenantId: string }) {
  // Pedidos: el último pedido se consulta cada 30 s.
  useEffect(() => {
    let alive = true;
    const check = async () => {
      const prefs = readPrefs();
      if (!prefs.orders) return;
      try {
        const { order } = await api<{ order: Latest | null }>("/api/orders/latest");
        if (!alive || !order) return;
        const seen = localStorage.getItem(seenKey(tenantId));
        localStorage.setItem(seenKey(tenantId), order.id);
        // La primera vez solo se recuerda: no avisar de un pedido viejo.
        if (!seen || seen === order.id || !claim(`pedido:${order.id}`)) return;
        if (prefs.sound) playChime("pedido");
        const name =
          [order.customer.nombre, order.customer.apellido].filter(Boolean).join(" ") || "Cliente";
        desktop(
          "Nuevo pedido",
          `${name} · ${Number(order.total).toFixed(2)} ${order.currency}${order.source === "ia" ? " · cerrado por la IA" : order.source === "web" ? " · tienda web" : ""}`,
          order.id,
          `/panel/pedidos?pedido=${order.id}`,
        );
      } catch {
        // Sin conexión o sesión vencida: se reintenta en la próxima vuelta.
      }
    };
    check();
    const t = setInterval(check, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [tenantId]);

  // Mensajes y clientes que piden asesor: en vivo por el mismo canal de la bandeja.
  useEffect(() => {
    const unlock = unlockAudioOnGesture();
    const es = new EventSource("/api/inbox/stream");
    es.onmessage = (ev) => {
      let e: StreamEvent;
      try {
        e = JSON.parse(ev.data) as StreamEvent;
      } catch {
        return;
      }
      if (!e.conversationId) return;
      const prefs = readPrefs();
      const href = `/panel/inbox?c=${e.conversationId}`;
      if (e.type === "handoff") {
        const minute = Math.floor(Date.now() / 60_000);
        if (!prefs.handoff || !claim(`asesor:${e.conversationId}:${minute}`)) return;
        if (prefs.sound) playChime("asesor");
        desktop(
          "Un cliente necesita un asesor",
          e.reason || "La IA pasó la conversación a una persona",
          `asesor:${e.conversationId}`,
          href,
        );
        return;
      }
      if (e.type === "message" && e.inbound && e.messageId) {
        const wanted =
          prefs.messages === "todos" || (prefs.messages === "sin_bot" && !e.inbound.botActive);
        // Conversación abierta y a la vista: no hace falta avisar.
        const watching =
          looking() && new URLSearchParams(window.location.search).get("c") === e.conversationId;
        if (!wanted || watching || !claim(`msg:${e.messageId}`)) return;
        if (prefs.sound) playChime("mensaje");
        desktop(e.inbound.from, e.inbound.preview || "Nuevo mensaje", e.conversationId, href);
      }
    };
    return () => {
      es.close();
      unlock();
    };
  }, []);
  return null;
}

export type NoticeState = "activo" | "pedir" | "bloqueado" | "no_soportado";

/** Estado de los avisos de escritorio en este navegador, y cómo activarlos. */
export function useBrowserNotices() {
  const [state, setState] = useState<NoticeState>("no_soportado");
  useEffect(() => {
    if (!supported()) return;
    const read = () => {
      const p = Notification.permission;
      setState(p === "granted" ? "activo" : p === "denied" ? "bloqueado" : "pedir");
    };
    read();
    // Si se cambia el permiso desde el candado del navegador, se ve al volver a la pestaña.
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
  const enable = async () => {
    if (!supported()) return;
    const p = await Notification.requestPermission();
    setState(p === "granted" ? "activo" : p === "denied" ? "bloqueado" : "pedir");
    if (p === "granted") {
      if (readPrefs().sound) playChime("pedido");
      new Notification("Avisos activados", {
        body: "Te avisaremos aquí de pedidos, mensajes y clientes que piden un asesor.",
      });
    }
  };
  return { state, enable };
}
