/**
 * Ventas reportadas a Meta (Conversions API para mensajes de WhatsApp): cuando un chat que
 * llegó por un anuncio de clic a WhatsApp termina en venta, Meta lo sabe y la campaña aprende
 * de ventas reales. Cada tienda lo activa a propósito; apagado no se envía nada.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { OrderStage } from "./orders.js";

export const META_TRIGGERS = {
  entregado: "Cuando el pedido se entrega (recomendado para contra entrega)",
  confirmado: "Cuando el pedido se confirma",
} as const;
export type MetaTrigger = keyof typeof META_TRIGGERS;

export const metaConversionsSchema = z.object({
  enabled: z.boolean(),
  /** prueba = los eventos se ven en «Probar eventos» de Meta pero no cuentan para campañas. */
  mode: z.enum(["prueba", "real"]),
  testCode: z
    .string()
    .trim()
    .max(40)
    .regex(/^[A-Za-z0-9_-]*$/, "El código de prueba solo lleva letras y números.")
    .optional()
    .default(""),
  trigger: z.enum(["entregado", "confirmado"]),
  /** Página de Facebook: respaldo para ventas sin identificador del anuncio (teléfono cifrado). */
  pageId: z
    .string()
    .trim()
    .regex(/^\d*$/, "El ID de la página son solo números.")
    .optional()
    .default(""),
  /** La tienda confirmó que ninguna otra herramienta reporta ventas de estos números. */
  confirmedNoDuplicates: z.boolean().optional().default(false),
  /** Desde cuándo está activo: solo se reportan pedidos creados después. */
  activatedAt: z.string().optional(),
});
export type MetaConversionsConfig = z.infer<typeof metaConversionsSchema>;

export const META_CONVERSIONS_OFF: MetaConversionsConfig = {
  enabled: false,
  mode: "prueba",
  testCode: "",
  trigger: "entregado",
  pageId: "",
  confirmedNoDuplicates: false,
};

/** Lee la configuración guardada (o la de «apagado» si no hay o está dañada). */
export function readMetaConversions(raw: unknown): MetaConversionsConfig {
  const r = metaConversionsSchema.safeParse(raw ?? {});
  return r.success ? r.data : META_CONVERSIONS_OFF;
}

/** Etapas en las que el pedido ya cuenta como venta según el disparador elegido. */
export const PURCHASE_STAGES: Record<MetaTrigger, OrderStage[]> = {
  entregado: ["entregado"],
  confirmado: ["confirmado", "guia_generada", "en_transito", "en_oficina", "novedad", "entregado"],
};

/** SHA-256 en hex, como pide Meta para los datos del cliente. */
export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

export interface PurchaseInput {
  orderId: string;
  total: number;
  currency: string;
  wabaId: string;
  ctwaClid: string | null;
  /** Teléfono internacional, solo dígitos. */
  phone: string | null;
  pageId: string;
  eventTime: number;
}

/**
 * Evento «Purchase» para el dataset de WhatsApp. Con `ctwa_clid` Meta lo une al clic del
 * anuncio; sin él, va el teléfono cifrado y la página (Meta intenta unirlo, 7 días). Sin
 * ninguno de los dos no hay forma de atribuirlo: devuelve null y no se envía.
 */
export function purchaseEvent(i: PurchaseInput) {
  const userData: Record<string, unknown> = { whatsapp_business_account_id: i.wabaId };
  if (i.ctwaClid) userData.ctwa_clid = i.ctwaClid;
  else {
    const digits = (i.phone ?? "").replace(/\D/g, "");
    if (!i.pageId || !digits) return null;
    userData.page_id = i.pageId;
    userData.ph = [sha256(digits)];
  }
  return {
    event_name: "Purchase",
    event_time: i.eventTime,
    /** Meta descarta repetidos con el mismo event_id: reintentar no duplica la venta. */
    event_id: `selichat-${i.orderId}`,
    action_source: "business_messaging",
    messaging_channel: "whatsapp",
    user_data: userData,
    custom_data: { currency: i.currency, value: Math.round(i.total * 100) / 100 },
  };
}
