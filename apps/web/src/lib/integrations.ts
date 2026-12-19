/** Integraciones de la tienda: las disponibles y las que llegan en próximas fases. */
import {
  CreditCard,
  type LucideIcon,
  Megaphone,
  MessageCircle,
  MessageSquareText,
  MessagesSquare,
  Mic,
  Send,
  Sparkles,
  Store,
  Truck,
} from "lucide-react";

export interface IntegrationInfo {
  key: string;
  name: string;
  description: string;
  icon: LucideIcon;
  href?: string;
  phase?: string;
}

export const INTEGRATIONS: IntegrationInfo[] = [
  {
    key: "ia",
    icon: Sparkles,
    name: "Modelos de IA",
    description:
      "Claude, OpenAI, Grok o Gemini con tus propias API keys, y qué modelo usa cada agente.",
    href: "/panel/integraciones/ia",
  },
  {
    key: "whatsapp",
    icon: MessageCircle,
    name: "WhatsApp",
    description: "Tu número de WhatsApp Business (Cloud API de Meta) y sus plantillas.",
    href: "/panel/integraciones/whatsapp",
  },
  {
    key: "messenger",
    icon: MessagesSquare,
    name: "Messenger e Instagram",
    description:
      "Los mensajes de tu página de Facebook y de tu Instagram llegan a Conversaciones y la IA los responde.",
    href: "/panel/integraciones/messenger",
  },
  {
    key: "dropi",
    icon: Truck,
    name: "Dropi",
    description:
      "Sube los pedidos confirmados, valida la cobertura y recibe los estados logísticos.",
    href: "/panel/integraciones/dropi",
  },
  {
    key: "meta",
    icon: Megaphone,
    name: "Meta (ventas de anuncios)",
    description:
      "Avisa a Meta qué chats de tus anuncios terminaron en venta, para que tus campañas aprendan.",
    href: "/panel/integraciones/meta",
  },
  {
    key: "telegram",
    icon: Send,
    name: "Telegram",
    description:
      "Avisos por Telegram: ventas, pedidos cancelados, clientes que quieren cancelar, chats para un asesor, quejas, retiros que Servientrega no registró, novedades de envío y resumen diario.",
    href: "/panel/integraciones/telegram",
  },
  {
    key: "sms",
    icon: MessageSquareText,
    name: "SMS",
    description: "Avisos logísticos por SMS cuando WhatsApp no llega.",
    phase: "Fase 5",
  },
  {
    key: "voz",
    icon: Mic,
    name: "Llamadas y voz con IA",
    description:
      "ElevenLabs: un agente llama a los clientes con pedidos en la agencia, y la bandeja envía notas de voz con la voz de tu tienda.",
    href: "/panel/integraciones/llamadas",
  },
  {
    key: "pagos",
    icon: CreditCard,
    name: "Pagos anticipados",
    description: "Links de pago para cobrar parte del envío (Confio, Payphone…).",
    phase: "Fase 7",
  },
  {
    key: "tiendas",
    icon: Store,
    name: "Shopify / WooCommerce",
    description: "Carritos abandonados y catálogo desde tu tienda online.",
    phase: "Fase 7",
  },
];
