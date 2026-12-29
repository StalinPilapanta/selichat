"use client";
/**
 * Paquete parado en la agencia: un cliente no retira y llega un pedido nuevo del mismo producto
 * para esa agencia. El pedido nuevo usa ese paquete (misma guía) en vez de enviar otro; el
 * cliente nuevo recibe el aviso de retiro, el pedido parado se cancela y, si el asesor lo marca,
 * a ese cliente se le avisa que su pedido se canceló (para que no vaya con la guía vieja).
 */
import { PackageOpen } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

export type ParkedPackage = {
  orderId: string;
  name: string;
  trackingCode: string | null;
  agencyName: string;
  arrivedAt: string;
  days: number;
  total: string;
  cashOnDelivery: boolean;
  /** El paquete trae otros adicionales (regalo de la oferta) que los de este pedido. */
  extrasDiffer?: boolean;
  /** Está en otra agencia de la misma provincia: hay que pedir el traslado a Servientrega. */
  transfer?: boolean;
  province?: string;
};

type ReassignResult = {
  trackingCode: string | null;
  total: string;
  previousTotal: string;
  priceChanged: boolean;
  extrasDiffer?: boolean;
  transfer?: boolean;
  notified: boolean;
  previousNotified: boolean | null;
};

const money = (v: string) => `$${Number(v).toFixed(2)}`;

/** Reasigna y devuelve el mensaje para el asesor. */
export async function reassign(p: {
  fromOrderId: string;
  toOrderId: string;
  fromName: string;
  notifyPrevious: boolean;
}) {
  const r = await api<ReassignResult>(`/api/orders/${p.toOrderId}/reassign`, {
    method: "POST",
    body: { fromOrderId: p.fromOrderId, notifyPrevious: p.notifyPrevious },
  });
  return [
    `Paquete reasignado ✓ Guía ${r.trackingCode ?? "—"}.`,
    r.transfer
      ? "Ahora pide el traslado a Servientrega: está en «En agencia» → Traslados, con el mensaje listo. Al cliente nuevo le llega «va en camino» y, cuando marques que llegó, el aviso de retiro con la guía."
      : r.notified
        ? "Al cliente nuevo le enviamos el aviso con la agencia y el número de guía."
        : "No salió el aviso al cliente nuevo (aviso «Llegó a la agencia» apagado, sin chat o fuera de 24 h sin plantilla): envíale la guía desde «En agencia».",
    r.previousNotified === true
      ? `A ${p.fromName} le avisamos que su pedido se canceló.`
      : r.previousNotified === false
        ? `No se pudo avisar a ${p.fromName} (sin chat o fuera de 24 h sin plantilla): escríbele para que no vaya a la agencia.`
        : "",
    r.priceChanged ? `La agencia cobra ${money(r.total)}.` : "",
    r.extrasDiffer ? "El pedido quedó con el regalo que trae el paquete." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Confirmación antes de reasignar: qué pasa con cada pedido, si cambia el valor a cobrar y la
 * casilla para avisar al cliente que no retiró.
 */
export function ReassignConfirm({
  from,
  to,
  guia,
  guideTotal,
  orderTotal,
  notifyDefault,
  extrasDiffer = false,
  transferTo,
  busy,
  onConfirm,
  onCancel,
}: {
  from: string;
  to: string;
  guia: string | null;
  guideTotal: string;
  orderTotal: string;
  notifyDefault: boolean;
  /** El paquete trae otro regalo/adicional que el que tenía el pedido nuevo. */
  extrasDiffer?: boolean;
  /** El paquete está en otra agencia de la provincia: agencia a la que hay que trasladarlo. */
  transferTo?: string;
  busy: boolean;
  onConfirm: (notifyPrevious: boolean) => void;
  onCancel: () => void;
}) {
  const [notify, setNotify] = useState(notifyDefault);
  const priceChanged = Number(guideTotal) !== Number(orderTotal);
  return (
    <div className="space-y-2 rounded-md border border-amber-300 bg-white p-3 text-sm dark:border-amber-800 dark:bg-zinc-900">
      <p className="font-medium">
        ¿Usar el paquete de {from}
        {guia ? ` (guía ${guia})` : ""} para {to}?
      </p>
      <ul className="list-disc space-y-1 pl-5 text-xs text-zinc-600 dark:text-zinc-300">
        {transferTo ? (
          <li className="font-medium text-sky-700 dark:text-sky-400">
            Está en otra agencia: hay que pedir a Servientrega que lo traslade a {transferTo}. Te
            dejamos el mensaje listo en «En agencia» → Traslados. A {to} le llega «va en camino» y,
            cuando marques que llegó, el aviso con la agencia y la guía.
          </li>
        ) : (
          <li>
            No se envía otro paquete: {to} lo retira con esa guía y le llega el aviso con la
            agencia.
          </li>
        )}
        <li>El pedido de {from} se cancela y ya no se le recuerda el retiro.</li>
        {priceChanged && (
          <li className="font-medium text-amber-700 dark:text-amber-400">
            La agencia cobra {money(guideTotal)} (valor de la guía) y el pedido de {to} es de{" "}
            {money(orderTotal)}: el pedido queda con {money(guideTotal)}.
          </li>
        )}
        {extrasDiffer && (
          <li className="font-medium text-amber-700 dark:text-amber-400">
            Mismo producto, pero el regalo o producto adicional del paquete es otro que el del
            pedido de {to}: {to} recibe lo que trae el paquete.
          </li>
        )}
      </ul>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={notify}
          onChange={(e) => setNotify(e.target.checked)}
        />
        <span>
          Avisar a {from} por WhatsApp que su pedido se canceló y ya no está en la agencia
          <span className="block text-xs text-zinc-500">
            Así no va a retirarlo con la guía vieja. El texto se edita en Integraciones → Dropi →
            Avisos («Paquete reasignado»).
          </span>
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => onConfirm(notify)}
        >
          {busy ? "Reasignando…" : "Sí, usar el paquete"}
        </button>
        <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

/** Pedidos aún sin subir → paquetes parados que les sirven (columna «Por subir»). */
export type ParkedByOrder = Record<string, ParkedPackage[]>;

export async function loadParkedByOrder(): Promise<ParkedByOrder> {
  return (await api<{ byOrder: ParkedByOrder }>("/api/orders/parked-packages")).byOrder;
}

/** Etiqueta para la tarjeta o fila de un pedido por subir: hay un paquete igual en su agencia. */
export function ParkedBadge({ packages }: { packages?: ParkedPackage[] }) {
  const p = packages?.[0];
  if (!p) return null;
  const more = (packages?.length ?? 1) - 1;
  return (
    <span
      title={`El paquete de ${p.name} lleva ${p.days} días en ${p.agencyName} y no lo retira. Abre el pedido para dárselo a este cliente en vez de enviar otro.`}
      className="inline-flex max-w-full items-start gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-[11px] leading-snug font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-200"
    >
      <PackageOpen className="mt-px size-3 shrink-0" />
      <span>
        Hay uno igual en {p.transfer ? "la provincia" : "agencia"} · {p.name}, {p.days} d
        {more > 0 ? ` (+${more})` : ""}
        {p.extrasDiffer ? " · otro regalo" : ""}
      </span>
    </span>
  );
}

/** En el detalle de un pedido aún sin subir: paquetes parados que le sirven. */
export function ParkedPackages({
  orderId,
  name,
  total,
  onDone,
}: {
  orderId: string;
  /** Nombre del cliente del pedido nuevo. */
  name: string;
  total: string;
  onDone: (message: string) => void;
}) {
  const [packages, setPackages] = useState<ParkedPackage[]>([]);
  const [notifyDefault, setNotifyDefault] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api<{ packages: ParkedPackage[]; notifyPreviousDefault?: boolean }>(
      `/api/orders/${orderId}/parked`,
    )
      .then((r) => {
        setPackages(r.packages);
        setNotifyDefault(Boolean(r.notifyPreviousDefault));
      })
      .catch(() => setPackages([]));
  }, [orderId]);
  useEffect(() => {
    load();
  }, [load]);

  if (!packages.length) return null;

  async function use(p: ParkedPackage, notifyPrevious: boolean) {
    setBusy(true);
    setError("");
    try {
      onDone(
        await reassign({
          fromOrderId: p.orderId,
          toOrderId: orderId,
          fromName: p.name,
          notifyPrevious,
        }),
      );
    } catch (e) {
      setError(errorMessage(e));
      setAsking(null);
      load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950">
      <p className="flex items-center gap-1.5 font-medium">
        <PackageOpen className="size-4" /> Hay un paquete igual parado en{" "}
        {packages.every((p) => p.transfer) ? "otra agencia de la provincia" : "la agencia"}
      </p>
      <p className="text-xs text-zinc-600 dark:text-zinc-300">
        Su cliente no lo retira. Úsalo para este pedido y no se envía otro: así no se devuelve.
      </p>
      <ul className="space-y-2">
        {packages.map((p) => (
          <li key={p.orderId} className="space-y-2 rounded-md bg-white/70 p-2 dark:bg-zinc-900/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="font-medium">
                  {p.name} · {p.days} días en agencia
                  {p.transfer && (
                    <span className="ml-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[11px] text-sky-800 dark:bg-sky-950 dark:text-sky-200">
                      otra agencia · con traslado
                    </span>
                  )}
                </div>
                <div className="text-xs text-zinc-500">
                  {p.agencyName}
                  {p.trackingCode ? ` · guía ${p.trackingCode}` : ""} · la agencia cobra{" "}
                  {p.cashOnDelivery ? money(p.total) : "$0 (pagado)"}
                </div>
              </div>
              {asking !== p.orderId && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => setAsking(p.orderId)}
                >
                  Usar este paquete
                </button>
              )}
            </div>
            {asking === p.orderId && (
              <ReassignConfirm
                from={p.name}
                to={name}
                guia={p.trackingCode}
                guideTotal={p.total}
                orderTotal={total}
                notifyDefault={notifyDefault}
                extrasDiffer={p.extrasDiffer}
                transferTo={p.transfer ? "la agencia de este pedido" : undefined}
                busy={busy}
                onConfirm={(notify) => use(p, notify)}
                onCancel={() => setAsking(null)}
              />
            )}
          </li>
        ))}
      </ul>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
