import { z } from "zod";
import type { InventoryMode } from "./store.js";

/**
 * Tipo de negocio de la tienda: decide qué se muestra en el panel, los primeros pasos y el
 * modo de inventario. Se guarda en `organization.metadata` ({ businessType }).
 */
export const BUSINESS_TYPES = [
  "dropshipping",
  "tienda",
  "restaurante",
  "citas",
  "digital",
] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export interface BusinessInfo {
  label: string;
  /** Una línea para la tarjeta al crear la tienda. */
  description: string;
  emoji: string;
  /** false = todavía no se puede elegir (se muestra como «Próximamente»). */
  available: boolean;
  inventoryMode: InventoryMode;
  /** Cómo se llama lo que vende (en los primeros pasos). */
  items: string;
}

export const BUSINESS_INFO: Record<BusinessType, BusinessInfo> = {
  dropshipping: {
    label: "Dropshipping",
    description: "Vendes productos de Dropi con pago contra entrega; Dropi despacha.",
    emoji: "📦",
    available: true,
    inventoryMode: "dropshipping",
    items: "productos",
  },
  tienda: {
    label: "Tienda con stock propio",
    description: "Tienes la mercadería: retiro en tu local, envío a domicilio o a agencia.",
    emoji: "🏪",
    available: true,
    inventoryMode: "propio",
    items: "productos",
  },
  restaurante: {
    label: "Restaurante o comida",
    description: "Tomas pedidos de tu menú por WhatsApp para retirar o delivery.",
    emoji: "🍔",
    available: true,
    inventoryMode: "propio",
    items: "platos del menú",
  },
  citas: {
    label: "Citas y servicios",
    description: "Barbería, odontología, psicología, consultorios: agenda por WhatsApp.",
    emoji: "📅",
    available: false,
    inventoryMode: "propio",
    items: "servicios",
  },
  digital: {
    label: "Cursos y productos digitales",
    description: "Vendes cursos o infoproductos y entregas el acceso al pagar.",
    emoji: "🎓",
    available: false,
    inventoryMode: "propio",
    items: "cursos",
  },
};

export const businessTypeSchema = z
  .enum(BUSINESS_TYPES)
  .refine((t) => BUSINESS_INFO[t].available, "Ese tipo de negocio todavía no está disponible");

/**
 * Tipo guardado en la organización; las tiendas creadas antes de existir el campo se deducen
 * de su modo de inventario.
 */
export function businessTypeOf(
  metadata: string | null | undefined,
  inventoryMode: string | null | undefined,
): BusinessType {
  try {
    const t = metadata ? (JSON.parse(metadata) as { businessType?: unknown }).businessType : null;
    if (typeof t === "string" && (BUSINESS_TYPES as readonly string[]).includes(t))
      return t as BusinessType;
  } catch {
    // metadata que no es JSON: se ignora.
  }
  return inventoryMode === "propio" ? "tienda" : "dropshipping";
}

/** Escribe el tipo en la metadata sin perder lo demás que tenga. */
export function withBusinessType(metadata: string | null | undefined, type: BusinessType) {
  let base: Record<string, unknown> = {};
  try {
    const parsed = metadata ? JSON.parse(metadata) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed;
  } catch {
    // se reemplaza
  }
  return JSON.stringify({ ...base, businessType: type });
}
