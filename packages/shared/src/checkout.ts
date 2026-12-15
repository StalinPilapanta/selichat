import { z } from "zod";
import {
  enabledDeliveries,
  LOCAL_DELIVERIES,
  LOCAL_DELIVERY_LABEL,
  type LocalDelivery,
} from "./store.js";

/**
 * Datos del pedido que el agente de ventas va completando en la conversación.
 * Se guardan en conversations.checkout_state y se muestran al asesor en la bandeja.
 */
export const CHECKOUT_FIELDS = {
  nombre: "Nombre completo",
  telefono: "Teléfono de contacto",
  provincia: "Provincia / departamento",
  ciudad: "Ciudad",
  direccion: "Dirección de entrega",
  referencia: "Referencia de la dirección",
  agencia: "Retiro en agencia",
  entrega: "Forma de entrega",
  cantidad: "Cantidad / oferta elegida",
  variante: "Variante",
  notas: "Notas del pedido",
} as const;
export type CheckoutField = keyof typeof CHECKOUT_FIELDS;

export const CHECKOUT_STAGES = ["descubrimiento", "datos", "confirmado", "cancelado"] as const;
export type CheckoutStage = (typeof CHECKOUT_STAGES)[number];

export const checkoutUpdateSchema = z.object({
  nombre: z.string().max(120).optional(),
  telefono: z.string().max(30).optional(),
  provincia: z.string().max(80).optional(),
  ciudad: z.string().max(80).optional(),
  direccion: z.string().max(300).optional(),
  referencia: z.string().max(300).optional(),
  /** Oficina de la transportadora donde retira el cliente (en vez de entrega a domicilio). */
  agencia: z.string().max(300).optional(),
  /** Inventario propio: retiro en el local, envío a domicilio o a agencia Servientrega. */
  entrega: z.enum(LOCAL_DELIVERIES).optional(),
  cantidad: z.string().max(120).optional(),
  variante: z.string().max(120).optional(),
  notas: z.string().max(500).optional(),
  etapa: z.enum(CHECKOUT_STAGES).optional(),
});
export type CheckoutState = z.infer<typeof checkoutUpdateSchema>;

/** Campos obligatorios para dar el pedido por confirmado. */
export const CHECKOUT_REQUIRED: CheckoutField[] = ["nombre", "ciudad", "direccion", "cantidad"];

export interface CheckoutRules {
  /** La tienda solo envía a agencia (retiro en oficina): la agencia es obligatoria. */
  agencyOnly?: boolean;
  /**
   * Inventario propio: formas de entrega activas de la tienda. Reemplaza las reglas de
   * Dropi (no se pide ciudad ni dirección si retira en el local).
   */
  local?: Record<LocalDelivery, boolean>;
  /** Cliente de Messenger/Instagram: no tenemos su teléfono, hay que pedírselo. */
  needsPhone?: boolean;
}

/** Forma de entrega elegida (o la única activa). */
export function chosenDelivery(
  s: CheckoutState,
  local: Record<LocalDelivery, boolean>,
): LocalDelivery | undefined {
  const opts = enabledDeliveries(local);
  if (s.entrega && opts.includes(s.entrega)) return s.entrega;
  return opts.length === 1 ? opts[0] : undefined;
}

export function missingCheckoutFields(
  s: CheckoutState,
  rules: CheckoutRules = {},
): CheckoutField[] {
  const missing = baseMissing(s, rules);
  return rules.needsPhone && !s.telefono?.trim() ? [...missing, "telefono"] : missing;
}

function baseMissing(s: CheckoutState, rules: CheckoutRules): CheckoutField[] {
  if (rules.local) {
    const entrega = chosenDelivery(s, rules.local);
    const req: CheckoutField[] = ["nombre", "cantidad"];
    if (!entrega) req.push("entrega");
    else if (entrega === "domicilio") req.push("ciudad", "direccion");
    else if (entrega === "agencia") req.push("agencia");
    return req.filter((k) => !s[k]?.trim());
  }
  if (rules.agencyOnly)
    return CHECKOUT_REQUIRED.map((k) => (k === "direccion" ? "agencia" : k)).filter(
      (k) => !s[k]?.trim(),
    );
  // Si retira en agencia, la agencia reemplaza a la dirección de entrega.
  return CHECKOUT_REQUIRED.filter(
    (k) => !s[k]?.trim() && !(k === "direccion" && s.agencia?.trim()),
  );
}

/** Agencia registrada «NOMBRE---SECTOR---DIRECCIÓN» (formato de las guías) legible. */
export function agencyLabel(v: string | undefined): string {
  return (v ?? "")
    .split("---")
    .map((x) => x.trim())
    .filter(Boolean)
    .join(" · ");
}

/** Resumen legible para el prompt del agente. */
export function describeCheckout(s: CheckoutState, rules: CheckoutRules = {}): string {
  const lines = (Object.keys(CHECKOUT_FIELDS) as CheckoutField[])
    .filter((k) => s[k]?.trim())
    .map(
      (k) =>
        `- ${CHECKOUT_FIELDS[k]}: ${
          k === "agencia"
            ? agencyLabel(s[k])
            : k === "entrega" && s.entrega
              ? LOCAL_DELIVERY_LABEL[s.entrega]
              : s[k]
        }`,
    );
  const missing = missingCheckoutFields(s, rules).map((k) => CHECKOUT_FIELDS[k]);
  return [
    `Etapa: ${s.etapa ?? "descubrimiento"}`,
    lines.length
      ? `Datos ya registrados (NO los vuelvas a pedir):\n${lines.join("\n")}`
      : "Aún no hay datos registrados.",
    missing.length
      ? `Faltan para confirmar: ${missing.join(", ")}`
      : "Ya están todos los datos obligatorios.",
  ].join("\n");
}
