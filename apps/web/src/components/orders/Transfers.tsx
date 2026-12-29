"use client";
/**
 * Traslados pendientes: paquetes parados que se dieron a un comprador de otra agencia de la
 * misma provincia. El asesor le pide el traslado a Servientrega (mensaje listo para copiar o
 * mandar por WhatsApp a la agencia, o llamando) y, cuando el paquete llega, lo marca: ahí el
 * cliente nuevo recibe el aviso de retiro con la guía. Si no lo trasladan, se deshace.
 */
import { Copy, MessageCircle, Phone, Truck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Transfer = {
  orderId: string;
  name: string;
  phone: string;
  trackingCode: string | null;
  fromAgency: string;
  toAgency: string;
  province: string;
  requestedAt: string;
  message: string;
  originPhone: string;
  originWhatsapp: string | null;
  lastMove: { text: string; at: string } | null;
  checkedAt: string | null;
};

const TRACKING = "https://www.servientrega.com.ec/Tracking/?guia={guia}&tipo=GUIA";

const when = (iso: string) =>
  new Date(iso).toLocaleString("es-EC", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** Pedido hace 2 días o más y el rastreo no muestra movimiento desde que se pidió. */
const stale = (t: Transfer) =>
  daysSince(t.requestedAt) >= 2 &&
  (!t.lastMove || new Date(t.lastMove.at).getTime() < new Date(t.requestedAt).getTime());

const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86400_000);

export function Transfers({
  version,
  onChange,
  onNotice,
}: {
  version: number;
  onChange: () => void;
  onNotice: (m: string) => void;
}) {
  const [list, setList] = useState<Transfer[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api<{ transfers: Transfer[] }>("/api/orders/transfers")
      .then((r) => setList(r.transfers))
      .catch(() => setList([]));
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version fuerza la recarga
  useEffect(load, [load, version]);

  if (!list.length) return null;

  async function act(t: Transfer, action: "llego" | "cancelar") {
    setBusy(t.orderId);
    setError("");
    try {
      const r = await api<{ notified?: boolean }>(`/api/orders/${t.orderId}/transfer/${action}`, {
        method: "POST",
      });
      onNotice(
        action === "llego"
          ? r.notified
            ? `Listo ✓ ${t.name} ya tiene el aviso con ${t.toAgency} y la guía. Empiezan los recordatorios.`
            : `Listo ✓ El pedido de ${t.name} quedó en agencia. No salió el aviso (apagado, sin chat o fuera de 24 h sin plantilla): envíale la guía desde su fila.`
          : `Traslado deshecho: el paquete vuelve al pedido anterior y el de ${t.name} quedó en «Revisar» para subirlo a Dropi.`,
      );
      setAsking(null);
      load();
      onChange();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function copy(t: Transfer) {
    await navigator.clipboard.writeText(t.message).catch(() => {});
    setCopied(t.orderId);
    setTimeout(() => setCopied(null), 2000);
  }

  return (
    <div className="space-y-2 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm dark:border-sky-800 dark:bg-sky-950">
      <p className="flex items-center gap-1.5 font-medium">
        <Truck className="size-4" /> Traslados por pedir o en camino ({list.length})
      </p>
      <p className="text-xs text-zinc-600 dark:text-zinc-300">
        Pide el traslado por el chat de Servientrega (copia el mensaje) o a la agencia donde está el
        paquete: por WhatsApp si tiene celular, o llamando. El cliente ya recibe «va en camino»;
        Selichat revisa el rastreo de Servientrega cada 2 horas y, cuando el paquete entra a la
        agencia nueva, lo marca solo y le envía al cliente el aviso de retiro con la guía. Si
        Servientrega te confirma antes, pulsa «Ya llegó».
      </p>
      <ul className="space-y-2">
        {list.map((t) => {
          const wa = t.originWhatsapp
            ? `https://wa.me/${t.originWhatsapp}?text=${encodeURIComponent(t.message)}`
            : null;
          return (
            <li
              key={t.orderId}
              className="space-y-2 rounded-md bg-white/70 p-2 dark:bg-zinc-900/60"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium">
                    {t.name}
                    {t.trackingCode ? ` · guía ${t.trackingCode}` : ""}
                  </div>
                  <div className="text-xs text-zinc-500">
                    {t.fromAgency} → {t.toAgency}
                    {t.province ? ` · ${t.province}` : ""} · pedido hace {daysSince(t.requestedAt)}{" "}
                    d
                  </div>
                  <div className="text-xs">
                    {t.lastMove ? (
                      <>
                        Rastreo: {t.lastMove.text}{" "}
                        <span className="text-zinc-500">({when(t.lastMove.at)})</span>
                      </>
                    ) : (
                      <span className="text-zinc-500">
                        {t.checkedAt
                          ? "El rastreo no muestra movimientos."
                          : "Rastreo aún sin consultar."}
                      </span>
                    )}
                    {t.trackingCode && (
                      <a
                        className="ml-1.5 underline"
                        href={TRACKING.replace("{guia}", encodeURIComponent(t.trackingCode))}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Ver rastreo
                      </a>
                    )}
                  </div>
                  {stale(t) && (
                    <div className="text-xs font-medium text-amber-700 dark:text-amber-400">
                      Lleva {daysSince(t.requestedAt)} días sin moverse desde que se pidió el
                      traslado: llama a la agencia o escribe de nuevo al chat de Servientrega.
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy !== null}
                    onClick={() => act(t, "llego")}
                  >
                    {busy === t.orderId ? "Guardando…" : "Ya llegó"}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={busy !== null}
                    onClick={() => setAsking(asking === t.orderId ? null : t.orderId)}
                  >
                    No lo trasladan
                  </button>
                </div>
              </div>
              <pre className="rounded bg-zinc-100 p-2 font-sans text-xs whitespace-pre-wrap dark:bg-zinc-800">
                {t.message}
              </pre>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" className="btn-ghost btn-sm" onClick={() => copy(t)}>
                  <Copy className="size-3.5" />{" "}
                  {copied === t.orderId ? "Copiado ✓" : "Copiar mensaje"}
                </button>
                {wa && (
                  <a className="btn-ghost btn-sm" href={wa} target="_blank" rel="noreferrer">
                    <MessageCircle className="size-3.5" /> WhatsApp de la agencia
                  </a>
                )}
                {t.originPhone && (
                  <a
                    className="btn-ghost btn-sm"
                    href={`tel:${t.originPhone.replace(/\s*ext\..*$/i, "").replace(/[^\d+]/g, "")}`}
                  >
                    <Phone className="size-3.5" /> Llamar a la agencia ({t.originPhone})
                  </a>
                )}
              </div>
              {asking === t.orderId && (
                <div className="space-y-2 rounded-md border border-amber-300 bg-white p-2 text-xs dark:border-amber-800 dark:bg-zinc-900">
                  <p>
                    ¿Servientrega no lo traslada? El paquete vuelve al pedido anterior (en{" "}
                    {t.fromAgency}) y el pedido de {t.name} queda en «Revisar» para subirlo a Dropi
                    y enviarle uno nuevo.
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null}
                      onClick={() => act(t, "cancelar")}
                    >
                      Sí, deshacer el traslado
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => setAsking(null)}
                    >
                      Volver
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
