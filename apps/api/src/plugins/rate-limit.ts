import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * Límite de peticiones en memoria (la API corre en una sola instancia).
 * Cuenta por sesión (cookie de better-auth) y, si no hay sesión, por IP: así una tienda no
 * agota el cupo de otra que salga por la misma IP, y nadie lo esquiva falseando X-Forwarded-For
 * una vez dentro. Las rutas que cuestan dinero o CPU (voz, IA, conversiones) tienen topes propios.
 */
export interface RateRule {
  name: string;
  method?: string;
  path: RegExp;
  limit: number;
  windowMs: number;
  /** Contar siempre por IP (rutas sin sesión, como el inicio de sesión). */
  byIp?: boolean;
}

const MIN = 60_000;

export const RATE_RULES: RateRule[] = [
  {
    name: "auth",
    method: "POST",
    path: /^\/api\/auth\/(sign-in|sign-up|forget-password|request-password-reset|reset-password|send-verification-email)/,
    limit: 10,
    windowMs: 10 * MIN,
    byIp: true,
  },
  {
    name: "llamada-prueba",
    method: "POST",
    path: /^\/api\/integrations\/llamadas\/test$/,
    limit: 5,
    windowMs: 10 * MIN,
  },
  {
    name: "voces",
    method: "POST",
    path: /^\/api\/integrations\/llamadas\/voices$/,
    limit: 10,
    windowMs: 10 * MIN,
  },
  { name: "tts", method: "POST", path: /^\/api\/voice\/tts$/, limit: 30, windowMs: 10 * MIN },
  {
    name: "ia",
    method: "POST",
    path: /^\/api\/(ai\/|agent\/(chat|simulate)$)/,
    limit: 40,
    windowMs: 10 * MIN,
  },
  { name: "importar", method: "POST", path: /^\/api\/import\//, limit: 10, windowMs: 10 * MIN },
  { name: "espia", method: "POST", path: /^\/api\/spy\/refresh$/, limit: 10, windowMs: 10 * MIN },
  {
    name: "codigo",
    method: "POST",
    path: /^\/api\/channels\/resend-code$/,
    limit: 5,
    windowMs: 10 * MIN,
  },
  {
    name: "archivos",
    method: "POST",
    path: /^\/api\/(uploads$|conversations\/[^/]+\/messages$)/,
    limit: 120,
    windowMs: MIN,
  },
  { name: "general", path: /^\/api\//, limit: 600, windowMs: MIN },
];

/** Sin límite: webhooks (firmados; Meta manda ráfagas), el stream de la bandeja y la salud. */
const EXEMPT = /^\/api\/(webhooks\/|inbox\/stream|health$)/;

function clientKey(req: FastifyRequest, byIp: boolean) {
  if (!byIp) {
    const m = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=([^;]+)/.exec(
      req.headers.cookie ?? "",
    );
    if (m?.[1]) return `s:${createHash("sha256").update(m[1]).digest("hex").slice(0, 32)}`;
  }
  return `ip:${req.ip}`;
}

export function rateLimit(app: FastifyInstance, rules: RateRule[] = RATE_RULES) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, MIN);
  sweep.unref();
  app.addHook("onClose", async () => clearInterval(sweep));

  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    if (!path.startsWith("/api/") || EXEMPT.test(path)) return;
    const rule = rules.find((r) => (!r.method || r.method === req.method) && r.path.test(path));
    if (!rule) return;

    const now = Date.now();
    const key = `${rule.name}|${clientKey(req, Boolean(rule.byIp))}`;
    let h = hits.get(key);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + rule.windowMs };
      hits.set(key, h);
    }
    h.count++;
    if (h.count > rule.limit) {
      const retry = Math.max(1, Math.ceil((h.resetAt - now) / 1000));
      req.log.warn({ regla: rule.name, clave: key.split("|")[1] }, "límite de peticiones");
      return reply
        .code(429)
        .header("retry-after", String(retry))
        .send({
          error: "demasiadas_peticiones",
          message: `Demasiadas solicitudes seguidas. Intenta de nuevo en ${retry < 60 ? `${retry} s` : `${Math.ceil(retry / 60)} min`}.`,
          reintentarEn: retry,
        });
    }
  });
}
