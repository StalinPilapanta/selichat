import { z } from "zod";

/** Etapas canónicas del pedido (columnas del tablero de Pedidos). */
export const ORDER_STAGES = {
  pendiente_subida: "Por subir a Dropi",
  /** Inventario propio: el cliente retira en el local. */
  apartado: "Apartado (retiro en local)",
  /** Inventario propio: se envía a domicilio. */
  por_entregar: "Por entregar a domicilio",
  /** Inventario propio: se envía a una agencia Servientrega. */
  por_enviar: "Por enviar a agencia",
  revision: "Revisar (riesgo)",
  error_subida: "Error al subir",
  por_confirmar: "Pendiente confirmación",
  confirmado: "Confirmado",
  guia_generada: "Guía generada",
  en_transito: "En tránsito",
  en_oficina: "En agencia",
  novedad: "Novedad",
  entregado: "Entregado",
  devolucion: "Devolución",
  cancelado: "Cancelado",
} as const;
export type OrderStage = keyof typeof ORDER_STAGES;
export const ORDER_STAGE_KEYS = Object.keys(ORDER_STAGES) as OrderStage[];

/** Etapas en las que el pedido todavía no está en Dropi (se puede editar y subir). */
export const LOCAL_STAGES: OrderStage[] = ["pendiente_subida", "revision", "error_subida"];
/**
 * Inventario propio: pedidos que esperan que el cliente retire o que la tienda los envíe.
 * Nunca se suben a Dropi; un asesor los marca como vendidos (entregado) o los cancela.
 */
export const OWN_STOCK_STAGES: OrderStage[] = ["apartado", "por_entregar", "por_enviar"];

const normStatus = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Estado crudo de Dropi (≈105 entre genéricos y de cada transportadora) → etapa canónica.
 * Por palabras clave, del más específico al más general. null = no se reconoce (se guarda
 * el estado crudo y la etapa no cambia).
 */
export function stageFromDropi(raw: string | null | undefined): OrderStage | null {
  if (!raw) return null;
  const s = normStatus(raw);
  if (!s) return null;
  if (/CANCELAD|ANULAD|RECHAZADO POR (EL )?CLIENTE/.test(s)) return "cancelado";
  if (/DEVOLUCION|DEVUELT|RETORNO|EN DEVOL|DEVOLVIENDO/.test(s)) return "devolucion";
  if (/NO ENTREGAD|NOVEDAD|SINIESTR|INCIDENCIA|RECHAZ|DIRECCION ERRADA|NO CONTESTA/.test(s))
    return "novedad";
  if (/ENTREGAD/.test(s)) return "entregado";
  if (/OFICINA|RETIRO EN|RECLAME EN|DISPONIBLE PARA RETIRO/.test(s)) return "en_oficina";
  if (
    /REPARTO|TRANSITO|DESPACHAD|EN CAMINO|RECOGID|EN RUTA|EN DISTRIBUCION|ADMITID|BODEGA|INGRESANDO|OPERATIVO|CONCESION/.test(
      s,
    )
  )
    return "en_transito";
  // «PREPARADO PARA TRANSPORTADORA» ya tiene guía: es la etapa de la guía, no «confirmado».
  if (/GUIA|PARA TRANSPORTADORA|LISTO PARA DESPACHO/.test(s)) return "guia_generada";
  if (/PENDIENTE CONFIRMACION|POR CONFIRMAR|BORRADOR/.test(s)) return "por_confirmar";
  if (/PENDIENTE|CONFIRMAD|PREPARAD|EN PREPARACION|EN PROCESO/.test(s)) return "confirmado";
  return null;
}

/** Orden del camino normal del pedido en Dropi (para no retroceder de etapa). */
const FLOW: OrderStage[] = [
  "por_confirmar",
  "confirmado",
  "guia_generada",
  "en_transito",
  "en_oficina",
];

/**
 * Etapa que queda tras un estado de Dropi. Dropi a veces reporta un estado «anterior» después
 * de otro (GUIA_GENERADA → PREPARADO…): dentro del camino normal no se retrocede. Con número
 * de guía, el pedido ya no está solo «confirmado».
 */
export function nextStage(
  current: OrderStage,
  incoming: OrderStage | null,
  trackingCode?: string,
): OrderStage | null {
  let next = incoming;
  if (next && trackingCode && (next === "por_confirmar" || next === "confirmado"))
    next = "guia_generada";
  if (!next) return null;
  const a = FLOW.indexOf(current);
  const b = FLOW.indexOf(next);
  if (a >= 0 && b >= 0 && b < a) return current;
  return next;
}

/** Países de Dropi y la URL base de su API de integraciones. */
export const DROPI_COUNTRIES = {
  EC: { name: "Ecuador", base: "https://api.dropi.ec/integrations/", dial: "593", trunk: "0" },
  CO: { name: "Colombia", base: "https://api.dropi.co/integrations/", dial: "57", trunk: "" },
  MX: { name: "México", base: "https://api.dropi.mx/integrations/", dial: "52", trunk: "" },
  PE: { name: "Perú", base: "https://api.dropi.pe/integrations/", dial: "51", trunk: "" },
  CL: { name: "Chile", base: "https://api.dropi.cl/integrations/", dial: "56", trunk: "" },
  PA: { name: "Panamá", base: "https://api.dropi.pa/integrations/", dial: "507", trunk: "" },
  PY: { name: "Paraguay", base: "https://api.dropi.com.py/integrations/", dial: "595", trunk: "0" },
  AR: { name: "Argentina", base: "https://api.dropi.ar/integrations/", dial: "54", trunk: "0" },
  CR: { name: "Costa Rica", base: "https://api.dropi.cr/integrations/", dial: "506", trunk: "" },
  ES: { name: "España", base: "https://api.dropi.com.es/integrations/", dial: "34", trunk: "" },
} as const;
export type DropiCountry = keyof typeof DROPI_COUNTRIES;

/** Reglas antifraude antes de subir (huella del comprador con los pedidos de la tienda). */
export const riskRulesSchema = z.object({
  enabled: z.boolean().default(false),
  /** % mínimo de entregas (entregados / finalizados). */
  minDeliveryRate: z.number().int().min(0).max(100).default(50),
  /** Solo se aplica si el comprador ya tiene al menos este nº de pedidos finalizados. */
  minOrders: z.number().int().min(1).max(50).default(2),
});
export type RiskRules = z.infer<typeof riskRulesSchema>;

/**
 * Compromiso de entrega: al cerrar la venta, si la huella del cliente muestra pocas entregas,
 * la IA le comenta que tuvo devoluciones y le pide comprometerse a recibir el pedido.
 */
export const commitmentSchema = z.object({
  enabled: z.boolean().default(true),
  /** Se activa si recibe menos de este % de sus pedidos. */
  maxDeliveryRate: z.number().int().min(1).max(100).default(50),
});
export type CommitmentRules = z.infer<typeof commitmentSchema>;

/**
 * Avisos por WhatsApp al cliente según el estado del pedido (agente logístico).
 * Cada aviso tiene texto editable con variables y, para cuando pasaron más de 24 h desde el
 * último mensaje del cliente, una plantilla aprobada de WhatsApp.
 */
export const NOTICE_KINDS = [
  "creado",
  "guia",
  "transito",
  "retiro",
  "recordatorio",
  "entregado",
  "novedad",
  "reasignado",
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export const NOTICE_INFO: Record<
  NoticeKind,
  { label: string; when: string; stage: OrderStage; defaultText: string }
> = {
  creado: {
    label: "Pedido creado",
    when: "Apenas el pedido se sube a Dropi (por la IA, un asesor o automáticamente)",
    stage: "por_confirmar",
    defaultText:
      "¡Hola {nombre}! ✅ Tu pedido de {producto} ya fue creado.\n🚚 Transportadora: {transportadora}\n⏱️ Tiempo de entrega: de 2 a 3 días laborables.\n\n{entrega}\n\nTe enviaremos la guía apenas se genere 📦",
  },
  guia: {
    label: "Guía generada",
    when: "Cuando Dropi genera la guía (si Dropi la entrega, se adjunta el PDF)",
    stage: "guia_generada",
    defaultText:
      "¡Hola {nombre}! 📦 Tu pedido de {producto} ya tiene guía: {guia} ({transportadora}).\n🔎 Síguelo aquí: {seguimiento}\n\n{entrega}",
  },
  transito: {
    label: "En camino",
    when: "Cuando la transportadora lo despacha",
    stage: "en_transito",
    defaultText:
      "¡Hola {nombre}! 🚚 Tu pedido de {producto} ya va en camino. Guía: {guia}.\n🔎 Revisa el estado de tu guía aquí: {seguimiento}",
  },
  retiro: {
    label: "Llegó a la agencia",
    when: "Apenas llega a la agencia (si es fuera de tu horario de envío, al abrir)",
    stage: "en_oficina",
    defaultText:
      "¡Hola {nombre}! 😊 Tu pedido de {producto} ya llegó a {agencia} y te espera 👇\n\n{agencia_info}\n\n🔖 Para retirarlo solo necesitas tu número de guía: {guia}\n💵 Valor a pagar: {total}",
  },
  recordatorio: {
    label: "Recordatorio de retiro",
    when: "Cada mañana, al abrir tu horario de envío, desde el día siguiente a la llegada y hasta que lo retire",
    stage: "en_oficina",
    defaultText:
      "¡Hola {nombre}! ⏰ Te recordamos que tu pedido de {producto} sigue esperándote en {agencia} 👇\n\n{agencia_info}\n\n💵 Valor a pagar: {total}\nRetíralo pronto para que no se devuelva 🙏",
  },
  entregado: {
    label: "Entregado",
    when: "Cuando Dropi lo marca como entregado",
    stage: "entregado",
    defaultText:
      "¡Hola {nombre}! 🎉 Ya recibiste tu {producto}. ¡Gracias por tu compra en {tienda}! Si tienes dudas sobre cómo usarlo, escríbenos por aquí.",
  },
  novedad: {
    label: "Novedad",
    when: "Cuando la transportadora reporta una novedad",
    stage: "novedad",
    defaultText:
      "Hola {nombre}, la transportadora nos reporta una novedad con tu pedido de {producto} ({motivo}). ¿Nos confirmas tu dirección o cuándo puedes recibirlo para reprogramar la entrega?\n🔎 Estado de tu guía: {seguimiento}",
  },
  reasignado: {
    label: "Paquete reasignado (al cliente que no retiró)",
    when: "Cuando un asesor le da su paquete parado en la agencia a otro cliente. Activado = la casilla «Avisar» viene marcada; el asesor decide en cada caso",
    stage: "cancelado",
    defaultText:
      "Hola {nombre}, como no pudimos coordinar el retiro de tu pedido de {producto}, lo cancelamos y ya no está disponible en la agencia. Si aún lo quieres, respóndenos por aquí y te hacemos uno nuevo 🙏",
  },
};

/** Rastreo público de una guía de Servientrega Ecuador. */
export const SERVIENTREGA_TRACKING =
  "https://www.servientrega.com.ec/Tracking/?guia={guia}&tipo=GUIA";
export const servientregaTrackingUrl = (guia: string) =>
  SERVIENTREGA_TRACKING.replace("{guia}", encodeURIComponent(guia));

/** Variables que se pueden usar en el texto de los avisos. */
export const NOTICE_VARIABLES: { key: string; label: string }[] = [
  { key: "nombre", label: "Nombre del cliente" },
  { key: "producto", label: "Producto" },
  { key: "guia", label: "Número de guía" },
  { key: "seguimiento", label: "Enlace de seguimiento" },
  { key: "transportadora", label: "Transportadora" },
  { key: "direccion", label: "Dirección de entrega (domicilio o agencia elegida)" },
  {
    key: "entrega",
    label: "Dónde lo recibe: ficha de la agencia o «Te lo entregamos en…» (varias líneas)",
  },
  {
    key: "agencia_info",
    label: "Ficha de la agencia: nombre, dirección, horarios, teléfono y mapa (varias líneas)",
  },
  { key: "agencia", label: "Agencia u oficina" },
  { key: "direccion_agencia", label: "Dirección de la agencia" },
  { key: "mapa", label: "Ubicación de la agencia en Google Maps (enlace)" },
  { key: "horario", label: "Horario de la agencia" },
  { key: "total", label: "Valor a pagar" },
  { key: "ciudad", label: "Ciudad" },
  { key: "estado", label: "Estado en Dropi" },
  { key: "motivo", label: "Motivo de la novedad (rastreo de Servientrega)" },
  { key: "tienda", label: "Nombre de la tienda" },
];
/**
 * Orden de las variables de una plantilla de WhatsApp: {{1}} nombre, {{2}} producto,
 * {{3}} guía, {{4}} agencia (o transportadora), {{5}} ciudad, {{6}} enlace de seguimiento,
 * {{7}} ubicación de la agencia en el mapa.
 * Se envían tantas como pida la plantilla.
 */
export const NOTICE_TEMPLATE_PARAMS = [
  "nombre",
  "producto",
  "guia",
  "agencia",
  "ciudad",
  "seguimiento",
  "mapa",
] as const;

/**
 * Plantillas sugeridas al conectar un número: las mismas que Meta ya aprobó en la cuenta de
 * Selichat (textos tal cual). Las de aviso usan las variables en el orden de
 * NOTICE_TEMPLATE_PARAMS y no empiezan ni terminan con variable (Meta las rechaza).
 */
export interface SuggestedTemplate {
  /** Aviso automático que la usa; sin aviso, se envía a mano o la usa otra función. */
  kind?: NoticeKind;
  /** Para qué sirve, si no es un aviso. */
  label?: string;
  name: string;
  /** Por defecto "es". */
  language?: string;
  body: string;
  examples: string[];
  /** Agrega el botón de Meta que pide permiso para llamar por WhatsApp. */
  callPermission?: boolean;
}

export const SUGGESTED_TEMPLATES: SuggestedTemplate[] = [
  {
    kind: "creado",
    name: "pedido_creado",
    body: "Hola {{1}}, \n\nQueremos confirmar que tu pedido de {{2}} fue creado con éxito. \n\nLlegará en 2 a 3 días laborables y te enviaremos la guía apenas se genere. ¡Gracias por tu compra!",
    examples: ["Ana", "Mega Red"],
  },
  {
    kind: "guia",
    name: "pedido_despachado",
    body: "Hola {{1}}, \n\nTu pedido de {{2}} ya fue despachado con la siguiente guía\n #{{3}} 🚚\n\nPuedes hacer el seguimiento de tu pedido en la página de la transportadora {{4}}\nAgencia {{5}}\n\nPuedes seguirlo aquí: {{6}} ¡Gracias por tu compra!",
    examples: [
      "Ana",
      "Mega Red",
      "1800456789",
      "Servientrega",
      "Ambato",
      "https://www.servientrega.com.ec/Tracking/?guia=1800456789&tipo=GUIA",
    ],
  },
  {
    kind: "transito",
    name: "pedido_en_camino",
    body: "Hola {{1}}, \n\nTe informamos que tu pedido de {{2}} con guía {{3}} se encuentra actualmente en proceso de reparto por parte de la transportadora.\nDestino: {{4}}, ciudad de {{5}}.\n\n🔎 Revisa el estado de tu guía aquí: {{6}}\n\nCualquier novedad relacionada con la entrega será informada por este mismo chat.",
    examples: [
      "Ana",
      "Mega Red",
      "1800456789",
      "la agencia Servientrega Ambato Centro",
      "Ambato",
      "https://www.servientrega.com.ec/Tracking/?guia=1800456789&tipo=GUIA",
    ],
  },
  {
    kind: "retiro",
    name: "pedido_en_agencia",
    body: "Hola {{1}} 😊,\n\nTu pedido de {{2}} con guía {{3}} \nYa se encuentra disponible en {{4}}, en la ciudad de {{5}}.\n\n🔎 Estado de tu guía: {{6}}\n📍 Ubicación de la agencia: {{7}}\n\nAcércate con tu número de guía y el valor a pagar para retirarlo.\n\n🙏 Te agradeceríamos mucho realizar el retiro lo antes posible para evitar inconvenientes.\n\n¡Gracias por confiar en nosotros!",
    examples: [
      "Ana",
      "Mega Red",
      "1800456789",
      "la agencia Servientrega Ambato Centro",
      "Ambato",
      "https://www.servientrega.com.ec/Tracking/?guia=1800456789&tipo=GUIA",
      "https://maps.google.com/?q=-1.240756,-78.630987",
    ],
  },
  {
    kind: "recordatorio",
    name: "recordatorio_retiro",
    body: "Hola {{1}} 👋,\n\nTe recordamos que tu pedido de {{2}} con guía {{3}} continúa disponible para retiro en {{4}}, en la ciudad de {{5}}.\n\nEstado de tu guía: {{6}}\nUbicación de la agencia: {{7}}\n\n⏰ Recuerda que la transportadora mantiene el paquete en oficina por un máximo de 4 días calendario. Después de ese tiempo pueden generarse DEVOLUCIONES que me afectan directamente a mi como te habia comentado! 😟\n\n🙏 Te recomendamos realizar el retiro lo antes posible para evitar inconvenientes.\n\nPuedes enviarme una foto del producto cuando ya lo tengas es para garantizar la entrega con la transportadora\n\n¿Nos ayudas acercándote hoy a retirarlo? 🚨",
    examples: [
      "Ana",
      "Mega Red",
      "1800456789",
      "la agencia Servientrega Ambato Centro",
      "Ambato",
      "https://www.servientrega.com.ec/Tracking/?guia=1800456789&tipo=GUIA",
      "https://maps.google.com/?q=-1.240756,-78.630987",
    ],
  },
  {
    kind: "entregado",
    name: "pedido_entregado",
    body: "Hola {{1}}, \n\nQueremos confirmar contigo si tu pedido de {{2}} con guía {{3}} fue entregado. \n\n¡Gracias por tu compra! Si tienes alguna duda, responde a este mensaje.",
    examples: ["Ana", "Mega Red", "1800456789"],
  },
  {
    kind: "novedad",
    name: "pedido_novedad",
    body: "Hola {{1}}, \n\nSe ha registrado una novedad en la entrega de tu pedido  {{2}} con guía {{3}}.\nDestino: {{4}}, ciudad de {{5}}.\n\n🔎 Revisa el estado de tu guía aquí: {{6}}\n\nResponde a este mensaje para ayudarte a solucionarlo.",
    examples: [
      "Ana",
      "Mega Red",
      "1800456789",
      "la agencia Servientrega Ambato Centro",
      "Ambato",
      "https://www.servientrega.com.ec/Tracking/?guia=1800456789&tipo=GUIA",
    ],
  },
  {
    kind: "reasignado",
    name: "pedido_reasignado",
    body: "Hola {{1}}, como no pudimos coordinar el retiro de tu pedido de {{2}}, lo cancelamos y ya no está disponible en la agencia. Si aún lo quieres, responde a este mensaje y te hacemos uno nuevo.",
    examples: ["Ana", "Mega Red"],
  },
  {
    label: "Confirmación de pedido (envío manual)",
    name: "order_confirmation",
    body: "Hola {{1}}, tu pedido {{2}} fue confirmado. Te avisaremos cuando salga a entrega.",
    examples: ["Ana", "#1024"],
  },
  {
    label: "Permiso para llamar por WhatsApp (Llamadas IA)",
    name: "permiso_llamada_utilidad",
    language: "es_EC",
    callPermission: true,
    body: "Hola 👋 Tu pedido está en la agencia. ¿Podemos llamarte por WhatsApp para coordinar cuándo lo retiras?",
    examples: [],
  },
];

export const noticeEventSchema = z.object({
  enabled: z.boolean().default(false),
  /** Texto propio (vacío = el texto sugerido). */
  text: z.string().max(1000).default(""),
  /** Plantilla aprobada para cuando la ventana de 24 h está cerrada. */
  template: z.string().trim().max(120).default(""),
});
export type NoticeEvent = z.infer<typeof noticeEventSchema>;

const OFF: NoticeEvent = { enabled: false, text: "", template: "" };

/** Convierte la configuración anterior (retiro/novedad/plantillas sueltas) a la nueva. */
function migrateNotices(v: unknown) {
  if (!v || typeof v !== "object" || "events" in v) return v;
  const o = v as Record<string, unknown>;
  const retiro = o.retiro === true;
  const tRetiro = typeof o.plantillaRetiro === "string" ? o.plantillaRetiro : "";
  const dias = Number(o.recordatorioDias ?? 2);
  return {
    // Antes 0 = «no recordar»; ahora el recordatorio tiene su propio interruptor.
    recordatorioDias: dias >= 1 ? dias : 2,
    idioma: o.idioma,
    events: {
      retiro: { enabled: retiro, text: "", template: tRetiro },
      recordatorio: {
        enabled: retiro && dias > 0,
        text: "",
        template: tRetiro,
      },
      novedad: {
        enabled: o.novedad === true,
        text: "",
        template: typeof o.plantillaNovedad === "string" ? o.plantillaNovedad : "",
      },
    },
  };
}

export const orderNoticesSchema = z.preprocess(
  migrateNotices,
  z.object({
    events: z
      .object({
        creado: noticeEventSchema.default(OFF),
        guia: noticeEventSchema.default(OFF),
        transito: noticeEventSchema.default(OFF),
        retiro: noticeEventSchema.default(OFF),
        recordatorio: noticeEventSchema.default(OFF),
        entregado: noticeEventSchema.default(OFF),
        novedad: noticeEventSchema.default(OFF),
        reasignado: noticeEventSchema.default(OFF),
      })
      .default({
        creado: OFF,
        guia: OFF,
        transito: OFF,
        retiro: OFF,
        recordatorio: OFF,
        entregado: OFF,
        novedad: OFF,
        reasignado: OFF,
      }),
    /**
     * Ya no se usa: el recordatorio de retiro sale cada mañana desde el día siguiente a la
     * llegada. Se conserva para leer configuraciones guardadas.
     */
    recordatorioDias: z.number().int().min(1).max(15).default(2),
    idioma: z.string().trim().max(10).default("es"),
    /**
     * Enlace de seguimiento con {guia} (por defecto el de Servientrega Ecuador). Vacío = no se
     * comparte enlace.
     */
    trackingUrl: z.string().trim().max(300).default(SERVIENTREGA_TRACKING),
  }),
);
export type OrderNotices = z.infer<typeof orderNoticesSchema>;

/** Variables como {nombre} → valor; las líneas que quedan vacías se quitan. */
export function renderNotice(text: string, vars: Record<string, string>) {
  return text
    .split("\n")
    .map((line) => {
      let empty = false;
      const out = line.replace(/\{([a-z_]+)\}/g, (m, k: string) => {
        if (!(k in vars)) return m;
        const v = (vars[k] ?? "").trim();
        if (!v) empty = true;
        return v;
      });
      // Línea que solo tenía una variable sin valor (p. ej. «📍 {direccion_agencia}») o una
      // etiqueta sin su valor (p. ej. «💵 Valor a pagar: {total}» sin cobro).
      if (!empty) return out;
      const rest = out.replace(/^[^\p{L}\p{N}]+/u, "");
      return !/[\p{L}\p{N}]{3,}/u.test(rest) || /:\s*$/.test(out) ? null : out;
    })
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const dropiOptionsSchema = z.object({
  /** Subir a Dropi apenas el cliente confirma con la IA. */
  autoUpload: z.boolean().default(true),
  rateType: z.enum(["CON RECAUDO", "SIN RECAUDO"]).default("CON RECAUDO"),
  /** Estado con el que se crea la orden en Dropi. */
  initialStatus: z.enum(["PENDIENTE CONFIRMACION", "PENDIENTE"]).default("PENDIENTE CONFIRMACION"),
  risk: riskRulesSchema.default({ enabled: false, minDeliveryRate: 50, minOrders: 2 }),
  /** La IA pide compromiso de entrega a clientes con devoluciones (huella). */
  commitment: commitmentSchema.prefault({}),
  /** No subir si ya hay en Dropi un pedido activo con ese teléfono en estos días (0 = no revisar). */
  duplicateDays: z.number().int().min(0).max(30).default(3),
  /**
   * Pedido nuevo para una agencia donde hay un paquete igual parado desde hace estos días (el
   * cliente no retira): no se sube y queda en «Revisar» para usar ese paquete (0 = no revisar).
   */
  reuseAgencyDays: z.number().int().min(0).max(7).default(3),
  /** Cotizar el envío antes de subir (cuenta conectada por MCP); sin cobertura no se sube. */
  quoteBeforeUpload: z.boolean().default(true),
  /** Revisar stock y costo de proveedor en Dropi antes de subir (MCP). */
  checkStock: z.boolean().default(true),
  /** A domicilio se usa la transportadora más barata que cotice, salvo estas (MCP). */
  excludedCarriers: z.array(z.string().trim().min(2).max(60)).max(20).default([]),
  notices: orderNoticesSchema.prefault({}),
});
export type DropiOptions = z.infer<typeof dropiOptionsSchema>;

/** Cantidad a partir del texto del pedido ("2 frascos", "la promo de 3", "dos"). */
export function parseQuantity(text: string | undefined): number {
  const t = (text ?? "").toLowerCase();
  const n = t.match(/\d+/);
  if (n) return Math.max(1, Math.min(99, Number(n[0])));
  const words: Record<string, number> = {
    un: 1,
    una: 1,
    uno: 1,
    dos: 2,
    tres: 3,
    cuatro: 4,
    cinco: 5,
    seis: 6,
  };
  for (const [w, v] of Object.entries(words)) if (new RegExp(`\\b${w}\\b`).test(t)) return v;
  return 1;
}

/** "Ana María Pérez Gómez" → nombre "Ana María", apellido "Pérez Gómez". */
export function splitName(full: string): { nombre: string; apellido: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { nombre: parts[0] ?? "", apellido: "" };
  if (parts.length === 2) return { nombre: parts[0] ?? "", apellido: parts[1] ?? "" };
  const half = Math.floor(parts.length / 2);
  return { nombre: parts.slice(0, half).join(" "), apellido: parts.slice(half).join(" ") };
}

/**
 * Teléfono nacional como lo guarda Dropi: sin indicativo ni 0 inicial (EC: 991234567). Así
 * coinciden la huella, los duplicados y lo que envía el bot de ventas.
 */
export function nationalPhone(phone: string, country: DropiCountry): string {
  const c = DROPI_COUNTRIES[country];
  let d = phone.replace(/\D/g, "");
  if (d.startsWith(c.dial) && d.length > c.dial.length + 6) d = d.slice(c.dial.length);
  if (c.trunk && d.startsWith(c.trunk) && d.length > 8) d = d.slice(c.trunk.length);
  return d;
}

/** Texto sin tildes ni mayúsculas para comparar nombres de ciudades y provincias. */
export function normPlace(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b(provincia|departamento|ciudad|canton|cantón)\s+(de(l)?\s+)?/g, "")
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Días que Servientrega guarda un paquete en la agencia antes de devolverlo. */
export const AGENCY_RETURN_DAYS = 7;

/**
 * Gestión del retiro en agencia. «sin_contactar» y «avisado» se deducen de los avisos
 * enviados; los demás los anota un asesor (o los detecta la respuesta del cliente).
 */
export const PICKUP_STATUS = {
  sin_contactar: "Sin contactar",
  avisado: "Avisado, sin respuesta",
  confirmo: "Confirmó que retira",
  no_contesta: "No contesta",
  retirado: "Ya retiró · falta Servientrega",
  no_quiere: "Ya no lo quiere",
} as const;
export type PickupStatus = keyof typeof PICKUP_STATUS;
/** Los que anota una persona (la IA también marca «retirado» cuando el cliente lo dice). */
export const PICKUP_MANUAL: PickupStatus[] = ["confirmo", "no_contesta", "retirado", "no_quiere"];
/**
 * Con estos el recordatorio diario de retiro deja de salir: el cliente ya lo retiró (falta que
 * Servientrega lo registre) o ya no lo quiere.
 */
export const PICKUP_STOPS_REMINDER: PickupStatus[] = ["retirado", "no_quiere"];

/**
 * ¿La gestión anotada es de esta estadía en la agencia? (una anterior a la llegada no cuenta:
 * el pedido pudo volver a la agencia).
 */
export function pickupForStay<T extends { at: string }>(
  pickup: T | null | undefined,
  arrivedAt: Date | string | null | undefined,
): T | null {
  if (!pickup) return null;
  if (!arrivedAt) return pickup;
  return new Date(pickup.at).getTime() >= new Date(arrivedAt).getTime() - 60_000 ? pickup : null;
}

/** Días completos desde que llegó a la agencia y cuántos quedan antes de la devolución. */
export function agencyDays(arrivedAt: Date | string | null | undefined, now = Date.now()) {
  if (!arrivedAt) return { days: null, left: null };
  const days = Math.max(0, Math.floor((now - new Date(arrivedAt).getTime()) / 86400_000));
  return { days, left: Math.max(0, AGENCY_RETURN_DAYS - days) };
}

type Amount = string | number | null | undefined;

/**
 * Ganancia de un pedido: lo que paga el cliente menos el costo de proveedor y el envío.
 * null si falta alguno de los dos costos (no se inventa una ganancia).
 */
export function orderProfit(o: { total: Amount; supplierCost?: Amount; shippingCost?: Amount }) {
  if (o.supplierCost == null || o.shippingCost == null || o.total == null) return null;
  const n = Number(o.total) - Number(o.supplierCost) - Number(o.shippingCost);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** Por dónde se gestionó el retiro de un pedido en agencia. */
export const FOLLOWUP_CHANNEL = {
  llamada: "Llamada",
  whatsapp: "WhatsApp",
  agencia: "Agencia",
  otro: "Otro",
} as const;
export type FollowupChannel = keyof typeof FOLLOWUP_CHANNEL;

/** Qué pasó en cada intento de gestión (un toque). */
export const FOLLOWUP_RESULT = {
  retira: "Contestó: retira",
  mas_dias: "Pide más días",
  no_contesta: "No contesta",
  numero_errado: "Número equivocado",
  mensaje_enviado: "Mensaje enviado",
  ya_retiro: "Ya retiró",
  no_quiere: "Ya no lo quiere",
} as const;
export type FollowupResult = keyof typeof FOLLOWUP_RESULT;

/** Estado del retiro que deja cada resultado (null: se queda el que tenía). */
export const FOLLOWUP_STATUS: Record<FollowupResult, PickupStatus | null> = {
  retira: "confirmo",
  mas_dias: "confirmo",
  no_contesta: "no_contesta",
  numero_errado: "no_contesta",
  mensaje_enviado: null,
  ya_retiro: "retirado",
  no_quiere: "no_quiere",
};

/**
 * ¿Toca gestionar hoy este pedido en agencia? (fechas AAAA-MM-DD en la zona de la tienda)
 * - Ya retiró o no lo quiere: no.
 * - Con próxima gestión agendada: cuando llega ese día.
 * - Dijo que retira hoy o más adelante: no, hasta el día siguiente.
 * - Si no: mientras nadie lo haya gestionado hoy.
 */
export function followupDue(
  o: {
    status: PickupStatus;
    nextDay: string | null;
    lastAttemptDay: string | null;
    promisedFor: string | null;
  },
  today: string,
) {
  if (o.status === "retirado" || o.status === "no_quiere") return false;
  if (o.nextDay) return o.nextDay <= today;
  if (o.status === "confirmo" && o.promisedFor && o.promisedFor >= today) return false;
  return o.lastAttemptDay !== today;
}
