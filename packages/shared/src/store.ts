import { z } from "zod";

/**
 * Tipo de tienda: dropshipping (Dropi envía y maneja el stock) o inventario propio (la
 * mercadería está en el local; el cliente retira, se le envía a domicilio o a una agencia
 * Servientrega y un asesor marca el pedido como vendido).
 */
export const INVENTORY_MODES = ["dropshipping", "propio"] as const;
export type InventoryMode = (typeof INVENTORY_MODES)[number];
export const INVENTORY_MODE_LABEL: Record<InventoryMode, string> = {
  dropshipping: "Dropshipping (Dropi)",
  propio: "Inventario propio",
};

/** Formas de entrega con inventario propio. */
export const LOCAL_DELIVERIES = ["local", "domicilio", "agencia"] as const;
export type LocalDelivery = (typeof LOCAL_DELIVERIES)[number];
export const LOCAL_DELIVERY_LABEL: Record<LocalDelivery, string> = {
  local: "Retiro en el local",
  domicilio: "Envío a domicilio",
  agencia: "Envío a agencia Servientrega",
};

const text = (max: number) => z.string().trim().max(max).default("");

/** Ficha del local físico (se envía al cliente con emojis, como la de las agencias). */
export const storeLocationSchema = z.object({
  nombre: text(120),
  direccion: text(300),
  referencia: text(300),
  horario: text(200),
  telefono: text(40),
  /** Enlace de Google Maps (u otro mapa) del local. */
  mapaUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => !v || /^https:\/\//i.test(v), "El enlace del mapa debe empezar con https://")
    .default(""),
});
export type StoreLocation = z.infer<typeof storeLocationSchema>;

export const localDeliverySchema = z.object({
  local: z.boolean().default(true),
  domicilio: z.boolean().default(false),
  agencia: z.boolean().default(false),
  /** Horas que se guarda un pedido apartado antes de liberarlo (0 = no vence). */
  horasApartado: z.number().int().min(0).max(720).default(48),
  /** Lo que dice el bot sobre el costo de los envíos (domicilio o agencia). */
  mensajeCargo: text(300),
  /** Costo fijo de envío que se suma al total (vacío = se confirma después). */
  costoEnvio: z
    .string()
    .trim()
    .max(12)
    .refine((v) => !v || /^\d+(\.\d{1,2})?$/.test(v), "Costo de envío inválido")
    .default(""),
});
export type LocalDeliveryConfig = z.infer<typeof localDeliverySchema>;

export const DEFAULT_CHARGE_MESSAGE =
  "Los envíos tienen un costo extra según la zona; te lo confirmamos antes de despachar.";

export const storeModeSchema = z.object({
  inventoryMode: z.enum(INVENTORY_MODES),
  location: storeLocationSchema,
  delivery: localDeliverySchema,
});
export type StoreMode = z.infer<typeof storeModeSchema>;

export const DEFAULT_LOCAL_DELIVERY: LocalDeliveryConfig = localDeliverySchema.parse({});
export const EMPTY_LOCATION: StoreLocation = storeLocationSchema.parse({});

/** Formas de entrega activas, en orden. */
export function enabledDeliveries(d: Pick<LocalDeliveryConfig, LocalDelivery>): LocalDelivery[] {
  return LOCAL_DELIVERIES.filter((k) => d[k]);
}

/** ¿La ficha del local tiene lo mínimo para que el cliente llegue? */
export const locationReady = (l: StoreLocation | null | undefined) =>
  Boolean(l?.nombre.trim() && l.direccion.trim());

/** Ficha del local con emojis, lista para enviar por WhatsApp. */
export function storeBlock(l: StoreLocation | null | undefined): string {
  if (!l) return "";
  const dir = [l.direccion, l.referencia && `(${l.referencia})`].filter(Boolean).join(" ");
  return [
    l.nombre && `🏪 *${l.nombre}*`,
    dir && `📍 ${dir}`,
    l.horario && `🕘 ${l.horario}`,
    l.telefono && `📞 ${l.telefono}`,
    l.mapaUrl && `🗺️ ${l.mapaUrl}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Lo que el bot dice sobre el costo de un envío. */
export function chargeText(
  d: Pick<LocalDeliveryConfig, "mensajeCargo" | "costoEnvio">,
  currency = "USD",
) {
  if (d.costoEnvio)
    return `El envío tiene un costo de ${Number(d.costoEnvio).toFixed(2)} ${currency}.`;
  return d.mensajeCargo.trim() || DEFAULT_CHARGE_MESSAGE;
}
