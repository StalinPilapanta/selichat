import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  ENCRYPTION_KEY: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  /** URL pública de la web: el navegador llega al API a través de ella (/api/*). */
  WEB_URL: z.url().default("http://localhost:3100"),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /**
   * Pedir que la persona confirme su correo antes de entrar (cuentas con contraseña).
   * Por defecto sí; en pruebas no (las pruebas crean cuentas sin bandeja de correo).
   */
  REQUIRE_EMAIL_VERIFICATION: z.enum(["true", "false"]).optional(),
  /**
   * Correos del dueño de Selichat (separados por coma): entran al panel de administración de la
   * plataforma (/admin). Solo cuentas con el correo confirmado.
   */
  PLATFORM_ADMIN_EMAILS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().default("Chatea <no-reply@example.com>"),
  LOG_LEVEL: z.string().default("info"),
  /** Carpeta donde se guardan los archivos subidos (volumen persistente en producción). */
  UPLOAD_DIR: z.string().default("./data/uploads"),
  /** Espera tras el último mensaje del cliente antes de que responda la IA (agrupa ráfagas). */
  AGENT_DEBOUNCE_MS: z.coerce.number().int().min(0).default(2500),
  /** Cada cuánto se revisan los recordatorios automáticos; 0 = desactivado. */
  FOLLOWUPS_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
  /** Consulta de estados en Dropi para tiendas conectadas por cuenta (MCP); 0 = apagado. */
  DROPI_SYNC_INTERVAL_MS: z.coerce.number().int().min(0).default(600_000),
  /** Buscador de agencias Servientrega (servicio servientrega-ubicaciones). Vacío = desactivado. */
  SERVIENTREGA_URL: z.string().default("https://servientrega.neolabsgroup.io"),
  /** WhatsApp por QR (Evolution API, servicio aparte). Vacío = opción no disponible. */
  EVOLUTION_URL: z.string().default(""),
  EVOLUTION_API_KEY: z.string().default(""),
  /** Dirección de este API vista desde Evolution (red interna); vacío = la pública (WEB_URL). */
  EVOLUTION_WEBHOOK_URL: z.string().default(""),
  /** Versión de la Graph API de Meta para WhatsApp Cloud. */
  WHATSAPP_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default("v27.0"),
  /**
   * WhatsApp Embedded Signup («Conectar con Facebook»). Las tres juntas activan el botón;
   * si falta alguna, solo queda la conexión manual con token propio.
   */
  META_APP_ID: z.string().trim().default(""),
  META_APP_SECRET: z.string().trim().default(""),
  /** ID de la configuración de «Facebook Login for Business» (variante Embedded Signup). */
  META_ES_CONFIG_ID: z.string().trim().default(""),
  /**
   * Configuración de «Facebook Login for Business» con los permisos de Messenger e Instagram
   * («Conectar con Facebook» en Integraciones → Messenger e Instagram). Con META_APP_ID y
   * META_APP_SECRET el webhook de plataforma ya funciona; sin esto el botón no aparece.
   */
  META_MSG_CONFIG_ID: z.string().trim().default(""),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Variables de entorno inválidas:\n${issues.join("\n")}`);
  }
  return parsed.data;
}
