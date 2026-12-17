/**
 * Ganancia debajo de un monto: lo cobrado menos el costo de proveedor y el envío.
 * Se usa en todo lugar donde se muestra dinero de pedidos (Inicio, Pedidos, En agencia, chat).
 */
import { orderProfit } from "@chatea/shared";
import Link from "next/link";

const fmt = (n: number, currency = "USD") => {
  try {
    return new Intl.NumberFormat("es-EC", { style: "currency", currency }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
};

/**
 * Ganancia de uno o varios pedidos. `missing`: pedidos que no suman porque no se conocen sus
 * costos (aún no se subieron a Dropi, o Dropi no dio el costo).
 */
export function Profit({
  value,
  missing = 0,
  currency = "USD",
  className = "",
  missingHref,
}: {
  value: number | null;
  missing?: number;
  currency?: string;
  className?: string;
  /** Enlace a la lista de los pedidos sin costos (para completarlos). */
  missingHref?: string;
}) {
  const label = `${missing} sin costo${missing === 1 ? "" : "s"}`;
  const missingText = missingHref ? (
    <Link href={missingHref} className="underline decoration-dotted hover:text-brand-700">
      {label}
    </Link>
  ) : (
    label
  );
  if (value == null)
    return (
      <div
        className={`text-xs text-zinc-400 dark:text-zinc-500 ${className}`}
        title="Falta el costo de proveedor o el de envío (se guardan al subir el pedido a Dropi)"
      >
        Ganancia: sin costos
        {missingHref && missing > 0 && <> · {missingText}</>}
      </div>
    );
  return (
    <div
      className={`text-xs font-medium ${value < 0 ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"} ${className}`}
      title="Lo cobrado menos el costo de proveedor y el envío"
    >
      Ganancia {fmt(value, currency)}
      {missing > 0 && <span className="font-normal text-zinc-500"> · {missingText}</span>}
    </div>
  );
}

type Costed = {
  total: string | number;
  supplierCost?: string | null;
  shippingCost?: string | null;
};

/** Suma la ganancia de una lista y cuenta los pedidos que no se pueden calcular. */
export function sumProfit(list: Costed[]) {
  let value = 0;
  let missing = 0;
  for (const o of list) {
    const p = orderProfit(o);
    if (p == null) missing++;
    else value += p;
  }
  return { value: list.length && missing === list.length ? null : value, missing };
}
