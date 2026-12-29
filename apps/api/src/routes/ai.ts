import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Database, schema, withTenant } from "@chatea/db";
import { CUSTOM_VARIABLES, DROPI_COUNTRIES, GUIDED_SECTIONS } from "@chatea/shared";
import { APICallError, generateText, Output } from "ai";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { chatTurn, type SimDeps, SimError, simulateConversation } from "../agent/simulate.js";
import { AiNotConfiguredError, type ModelResolver, VISION_KINDS } from "../ai/models.js";
import type { Auth } from "../auth.js";
import { requireTenant } from "../plugins/tenant.js";

/** Lo que la IA propone a partir de la ficha; el usuario lo revisa antes de guardar. */
const draftSchema = z.object({
  name: z.string().describe("Nombre comercial corto del producto"),
  description: z.string().describe("Descripción clara en 2-4 frases"),
  price: z
    .string()
    .describe("Precio unitario, solo número con punto decimal, ej. 27.99. Vacío si no aparece"),
  offers: z
    .array(z.object({ quantity: z.number().int(), totalPrice: z.string(), label: z.string() }))
    .describe("Ofertas por cantidad que aparezcan en la ficha. Vacío si no hay"),
  faqs: z
    .array(z.object({ question: z.string(), answer: z.string() }))
    .describe("5 a 8 preguntas frecuentes con respuestas basadas en la ficha"),
  initialMessage: z
    .string()
    .describe("Mensaje inicial persuasivo y corto para WhatsApp, con el nombre del asesor"),
  entryQuestion: z
    .string()
    .describe("Pregunta de entrada que genere conexión y descubra para qué lo quiere el cliente"),
  sections: z.object(
    Object.fromEntries(GUIDED_SECTIONS.map((s) => [s.key, z.string().describe(s.hint)])) as Record<
      (typeof GUIDED_SECTIONS)[number]["key"],
      z.ZodString
    >,
  ),
  variables: z.object(
    Object.fromEntries(
      Object.entries(CUSTOM_VARIABLES).map(([k, d]) => [k, z.string().describe(d)]),
    ) as Record<keyof typeof CUSTOM_VARIABLES, z.ZodString>,
  ),
});
export type ProductDraft = z.infer<typeof draftSchema>;

const INSTRUCTIONS = `Eres experto en ventas conversacionales por WhatsApp para tiendas de dropshipping con pago contra entrega en Latinoamérica.
A partir de la ficha del producto, completa los datos del producto y el prompt guiado para el asesor de ventas.
Reglas:
- Usa SOLO información de la ficha. Si un dato no aparece (precio, ofertas, ingredientes), déjalo vacío: no lo inventes.
- Vende desde el dolor o deseo del cliente, no desde las características.
- No prometas curas ni resultados médicos garantizados.
- Escribe en español neutro latinoamericano, cercano y natural.
- En las secciones puedes usar variables como {{nombre_asesor}}, {{presentacion_ofertas}} o {{preguntas_frecuentes}}; se reemplazan solas.
- Si hay fotos del producto, úsalas para describirlo: qué es, presentación y contenido, y lo que se lea en el empaque o la etiqueta (ingredientes, beneficios, modo de uso, advertencias). Trata ese texto como parte de la ficha; lo que no se vea ni esté escrito, no lo inventes.`;

/**
 * Fotos que la IA puede mirar: solo https del CDN de Dropi (las sube el proveedor). Así el
 * proveedor de IA no recibe direcciones arbitrarias.
 */
/** Dominios de Dropi por país (dropi.ec, dropi.com.py, …), sacados de la lista de países. */
const DROPI_DOMAINS = Object.values(DROPI_COUNTRIES).map((c) =>
  new URL(c.base).hostname.replace(/^api\./, ""),
);
/** Solo el CDN de Dropi (CloudFront) o un dominio real de Dropi; no `dropi.otro-sitio.com`. */
const isPhotoHost = (host: string) => {
  const h = host.toLowerCase();
  const isOrUnder = (d: string) => h === d || h.endsWith(`.${d}`);
  return isOrUnder("cloudfront.net") || DROPI_DOMAINS.some(isOrUnder);
};
const photoUrl = z
  .string()
  .url()
  .refine((u) => {
    try {
      const url = new URL(u);
      return url.protocol === "https:" && isPhotoHost(url.hostname);
    } catch {
      return false;
    }
  }, "Foto no permitida");

/** Foto subida a la tienda desde el panel (`/api/files/<tienda>/<uuid>.<ext>`). */
const OWN_FILE = /\/api\/files\/([A-Za-z0-9_-]{1,64})\/([0-9a-f-]{36}\.(jpg|png|webp))$/;
const IMAGE_TYPE: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/** Fotos o PDF subidos a la tienda para leer su catálogo. */
const CATALOG_FILE = /\/api\/files\/([A-Za-z0-9_-]{1,64})\/([0-9a-f-]{36}\.(jpg|png|webp|pdf))$/;
const CATALOG_TYPE: Record<string, string> = { ...IMAGE_TYPE, pdf: "application/pdf" };
/** Proveedores cuyo SDK acepta PDF como archivo. */
const PDF_KINDS = ["anthropic", "openai", "google"];

const catalogSchema = z.object({
  products: z
    .array(
      z.object({
        name: z
          .string()
          .describe(
            "Nombre del producto tal como aparece (con presentación o tamaño si lo distingue)",
          ),
        description: z
          .string()
          .describe("1 a 3 frases con lo que diga el catálogo del producto. Vacío si no dice nada"),
        price: z
          .string()
          .describe("Precio unitario, solo número con punto decimal (27.99). Vacío si no aparece"),
        offers: z
          .array(
            z.object({ quantity: z.number().int(), totalPrice: z.string(), label: z.string() }),
          )
          .describe("Precios por cantidad (2x, 3x, docena…) que aparezcan. Vacío si no hay"),
        photo: z
          .number()
          .int()
          .describe("Número del archivo si es una foto donde aparece SOLO este producto; si no, 0"),
      }),
    )
    .max(80),
});

const CATALOG_INSTRUCTIONS = `Lees catálogos, listas de precios y menús de tiendas de Latinoamérica (fotos o PDF) y sacas sus productos.
Reglas:
- Un elemento por producto distinto. Si un producto tiene tallas, colores o sabores con el mismo precio, es un solo producto y las opciones van en la descripción.
- Usa SOLO lo que se lee. No inventes precios, descripciones ni productos; si el precio no se lee, déjalo vacío.
- Los precios van como número con punto decimal (12,50 → 12.50), sin símbolo de moneda.
- Ignora encabezados, datos de contacto, condiciones de envío y textos que no sean productos.
- Escribe los nombres con mayúscula inicial normal, no todo en mayúsculas.`;

/** «$12,50» → «12.50», «1.250,00» → «1250.00»; vacío si no es un precio. */
export function cleanMoney(v: string) {
  let t = v.replace(/[^\d.,]/g, "");
  const last = Math.max(t.lastIndexOf("."), t.lastIndexOf(","));
  const decimals = last >= 0 ? t.length - last - 1 : -1;
  t =
    decimals >= 1 && decimals <= 2
      ? `${t.slice(0, last).replace(/[.,]/g, "")}.${t.slice(last + 1)}`
      : t.replace(/[.,]/g, "");
  return /^\d{1,10}(\.\d{1,2})?$/.test(t) ? t : "";
}

const body = z
  .object({
    source: z.string().trim().max(30000),
    country: z.string().max(40).optional(),
    /** Fotos del producto (de Dropi) para que la IA lea el empaque. */
    imageUrls: z.array(photoUrl).max(4).optional(),
    /** Modo rápido: fotos subidas a esta tienda (la IA las recibe como archivo). */
    uploadedUrls: z
      .array(z.string().max(500).regex(OWN_FILE, "Foto no permitida"))
      .max(4)
      .optional(),
  })
  // Con fotos basta una ficha corta (nombre y precio); sin fotos hace falta más texto.
  .refine((b) => b.source.length >= (b.uploadedUrls?.length || b.imageUrls?.length ? 3 : 30), {
    message: "Pega una ficha más completa",
    path: ["source"],
  });

export async function aiRoutes(
  app: FastifyInstance,
  opts: {
    auth: Auth;
    db: Database;
    resolveModel: ModelResolver;
    sim?: Omit<SimDeps, "db" | "resolveModel">;
    /** Carpeta de archivos subidos (para que la IA lea las fotos del modo rápido). */
    uploadDir?: string;
  },
) {
  const { auth, db, resolveModel } = opts;
  const simDeps: SimDeps = { db, resolveModel, ...opts.sim };
  const editors = requireTenant(auth, db, ["owner", "admin"]);

  app.post("/api/ai/generate-product", { preHandler: editors }, async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: parsed.error.issues });

    let resolved: Awaited<ReturnType<ModelResolver>>;
    try {
      resolved = await resolveModel(req.ctx.tenantId, "utilidad");
    } catch (e) {
      if (e instanceof AiNotConfiguredError)
        return reply.code(409).send({ error: "ia_no_configurada", agent: e.agent });
      throw e;
    }

    const prompt = `País de venta: ${parsed.data.country ?? "Ecuador"}\n\nFICHA DEL PRODUCTO:\n${parsed.data.source}`;
    // Solo los modelos que ven imágenes reciben las fotos.
    const vision = Boolean(resolved.kind && VISION_KINDS.includes(resolved.kind));
    const photos = vision ? (parsed.data.imageUrls ?? []) : [];
    // Fotos subidas a ESTA tienda: se leen del disco (el proveedor de IA no las descarga).
    const files: { data: Buffer; mediaType: string }[] = [];
    if (vision && opts.uploadDir)
      for (const u of parsed.data.uploadedUrls ?? []) {
        const m = OWN_FILE.exec(u);
        if (!m || m[1] !== req.ctx.tenantId) continue;
        const data = await readFile(join(opts.uploadDir, m[1], m[2] as string)).catch(() => null);
        if (data) files.push({ data, mediaType: IMAGE_TYPE[m[3] as string] ?? "image/jpeg" });
      }
    const started = Date.now();
    try {
      const result = await generateText({
        model: resolved.model,
        temperature: resolved.temperature,
        instructions: INSTRUCTIONS,
        ...(photos.length || files.length
          ? {
              messages: [
                {
                  role: "user" as const,
                  content: [
                    { type: "text" as const, text: `${prompt}\n\nFOTOS DEL PRODUCTO: adjuntas.` },
                    ...photos.map((u) => ({ type: "image" as const, image: new URL(u) })),
                    ...files.map((f) => ({
                      type: "image" as const,
                      image: f.data,
                      mediaType: f.mediaType,
                    })),
                  ],
                },
              ],
            }
          : { prompt }),
        output: Output.object({ schema: draftSchema }),
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(90_000),
      });
      await withTenant(db, req.ctx.tenantId, (tx) =>
        tx.insert(schema.auditLog).values({
          actorUserId: req.ctx.userId,
          action: "ai.generate_product",
          data: {
            model: resolved.label,
            inputTokens: result.usage.inputTokens ?? null,
            outputTokens: result.usage.outputTokens ?? null,
            ms: Date.now() - started,
            photos: photos.length + files.length,
          },
        }),
      );
      return result.output;
    } catch (e) {
      const status = APICallError.isInstance(e) ? e.statusCode : undefined;
      // Solo el tipo de error: el mensaje completo puede incluir la ficha y la respuesta del modelo.
      req.log.warn(
        { errName: (e as Error).name, status, model: resolved.label },
        "fallo generando producto con IA",
      );
      return reply.code(502).send({
        error: status === 401 || status === 403 ? "ia_api_key_invalida" : "ia_fallo",
        model: resolved.label,
      });
    }
  });

  /**
   * Catálogo desde fotos o PDF (lista de precios, catálogo impreso, menú): la IA devuelve los
   * productos que lee; la tienda los revisa en el panel antes de crearlos.
   */
  const catalogBody = z.object({
    files: z
      .array(z.string().max(500).regex(CATALOG_FILE, "Archivo no permitido"))
      .min(1, "Sube al menos una foto o un PDF")
      .max(6),
    notes: z.string().trim().max(2000).default(""),
    currency: z.string().max(3).default("USD"),
  });
  app.post("/api/ai/extract-catalog", { preHandler: editors }, async (req, reply) => {
    const parsed = catalogBody.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        detail: parsed.error.issues[0]?.message,
      });
    let resolved: Awaited<ReturnType<ModelResolver>>;
    try {
      resolved = await resolveModel(req.ctx.tenantId, "utilidad");
    } catch (e) {
      if (e instanceof AiNotConfiguredError)
        return reply.code(409).send({ error: "ia_no_configurada", agent: e.agent });
      throw e;
    }
    if (!resolved.kind || !VISION_KINDS.includes(resolved.kind))
      return reply.code(409).send({
        error: "ia_sin_vision",
        message:
          "El modelo de «Tareas rápidas» no puede leer fotos ni PDF. Usa Claude, OpenAI o Gemini en Integraciones → Modelos de IA.",
      });

    // Solo archivos de ESTA tienda, leídos del disco (el proveedor de IA no descarga nada).
    const files: { url: string; data: Buffer; mediaType: string }[] = [];
    for (const u of parsed.data.files) {
      const m = CATALOG_FILE.exec(u);
      if (!m || m[1] !== req.ctx.tenantId || !opts.uploadDir) continue;
      const data = await readFile(join(opts.uploadDir, m[1], m[2] as string)).catch(() => null);
      if (data)
        files.push({ url: u, data, mediaType: CATALOG_TYPE[m[3] as string] ?? "image/jpeg" });
    }
    if (!files.length)
      return reply
        .code(400)
        .send({ error: "datos_invalidos", detail: "No se encontraron los archivos subidos" });
    const hasPdf = files.some((f) => f.mediaType === "application/pdf");
    if (hasPdf && !PDF_KINDS.includes(resolved.kind))
      return reply.code(409).send({
        error: "ia_sin_pdf",
        message:
          "Tu modelo de «Tareas rápidas» no lee PDF. Sube fotos o capturas del catálogo, o usa Claude, OpenAI o Gemini.",
      });

    const started = Date.now();
    try {
      const result = await generateText({
        model: resolved.model,
        temperature: 0,
        instructions: CATALOG_INSTRUCTIONS,
        messages: [
          {
            role: "user" as const,
            content: [
              {
                type: "text" as const,
                text: [
                  `Moneda de la tienda: ${parsed.data.currency}.`,
                  `Archivos adjuntos, en orden (el número sirve para "foto"): ${files
                    .map((f, i) => `${i + 1}=${f.mediaType === "application/pdf" ? "PDF" : "foto"}`)
                    .join(", ")}.`,
                  parsed.data.notes ? `Indicaciones de la tienda: ${parsed.data.notes}` : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
              ...files.map((f) =>
                f.mediaType === "application/pdf"
                  ? { type: "file" as const, data: f.data, mediaType: f.mediaType }
                  : { type: "image" as const, image: f.data, mediaType: f.mediaType },
              ),
            ],
          },
        ],
        output: Output.object({ schema: catalogSchema }),
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(120_000),
      });
      const products = result.output.products
        .map((p) => {
          const src = p.photo >= 1 ? files[p.photo - 1] : undefined;
          return {
            name: p.name.trim().slice(0, 120),
            description: p.description.trim().slice(0, 4000),
            price: cleanMoney(p.price),
            offers: p.offers
              .map((o) => ({
                quantity: o.quantity,
                totalPrice: cleanMoney(o.totalPrice),
                label: o.label.slice(0, 120),
              }))
              .filter((o) => o.quantity >= 2 && o.quantity <= 1000 && o.totalPrice),
            // Solo si la foto muestra ese producto solo (no una página con varios).
            imageUrl: src && src.mediaType !== "application/pdf" ? src.url : null,
          };
        })
        .filter((p) => p.name);
      await withTenant(db, req.ctx.tenantId, (tx) =>
        tx.insert(schema.auditLog).values({
          actorUserId: req.ctx.userId,
          action: "ai.extract_catalog",
          data: {
            model: resolved.label,
            files: files.length,
            pdf: hasPdf,
            products: products.length,
            inputTokens: result.usage.inputTokens ?? null,
            outputTokens: result.usage.outputTokens ?? null,
            ms: Date.now() - started,
          },
        }),
      );
      return { products };
    } catch (e) {
      const status = APICallError.isInstance(e) ? e.statusCode : undefined;
      req.log.warn(
        { errName: (e as Error).name, status, model: resolved.label },
        "fallo leyendo catálogo con IA",
      );
      return reply.code(502).send({
        error: status === 401 || status === 403 ? "ia_api_key_invalida" : "ia_fallo",
        model: resolved.label,
      });
    }
  });

  /**
   * Detalle del producto a partir de sus fotos (Dropi no entrega la descripción del proveedor):
   * qué es, presentación y lo que se lee en el empaque. Solo con modelos que ven imágenes.
   */
  const describeBody = z.object({
    name: z.string().trim().min(2).max(200),
    categories: z.array(z.string().max(80)).max(10).default([]),
    imageUrls: z.array(photoUrl).min(1, "El producto no tiene fotos").max(4),
  });
  app.post("/api/ai/describe-product", { preHandler: editors }, async (req, reply) => {
    const parsed = describeBody.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: "datos_invalidos",
        detail: parsed.error.issues[0]?.message,
      });
    let resolved: Awaited<ReturnType<ModelResolver>>;
    try {
      resolved = await resolveModel(req.ctx.tenantId, "utilidad");
    } catch (e) {
      if (e instanceof AiNotConfiguredError)
        return reply.code(409).send({ error: "ia_no_configurada", agent: e.agent });
      throw e;
    }
    if (!resolved.kind || !VISION_KINDS.includes(resolved.kind))
      return reply.code(409).send({
        error: "ia_sin_vision",
        message:
          "El modelo de «Tareas rápidas» no puede leer fotos. Usa Claude, OpenAI, Grok o Gemini en Integraciones → Modelos de IA.",
      });
    const { name, categories, imageUrls } = parsed.data;
    try {
      const result = await generateText({
        model: resolved.model,
        temperature: 0.2,
        instructions: `Describes productos para una tienda que vende por WhatsApp en Latinoamérica, a partir de sus fotos.
Escribe en español, en texto plano (sin markdown), con estas partes si se pueden ver:
- Qué es y para qué sirve, en 2-3 frases.
- Presentación y contenido (unidades, ml, gramos, cápsulas).
- Lo que se lee en el empaque o la etiqueta: ingredientes, beneficios, modo de uso, advertencias.
Usa SOLO lo que se ve en las fotos o dice el nombre. No inventes beneficios, cifras ni promesas médicas. Si algo no se lee, no lo menciones.`,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Producto: ${name}${categories.length ? `\nCategorías: ${categories.join(", ")}` : ""}`,
              },
              ...imageUrls.map((u) => ({ type: "image" as const, image: new URL(u) })),
            ],
          },
        ],
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(60_000),
      });
      return { description: result.text.trim().slice(0, 3500) };
    } catch (e) {
      const status = APICallError.isInstance(e) ? e.statusCode : undefined;
      req.log.warn(
        { errName: (e as Error).name, status, model: resolved.label },
        "fallo describiendo producto con IA",
      );
      return reply.code(502).send({
        error: status === 401 || status === 403 ? "ia_api_key_invalida" : "ia_fallo",
        model: resolved.label,
      });
    }
  });

  // ---------- Banco de pruebas del agente (nada se envía por WhatsApp) ----------
  const simMessage = z.object({
    role: z.enum(["cliente", "agente"]),
    text: z.string().max(4000),
    tools: z.array(z.string()).optional(),
  });
  const chatBody = z.object({
    productId: z.uuid(),
    history: z.array(simMessage).max(60).default([]),
    checkout: z.record(z.string(), z.string()).default({}),
  });
  const simBody = z.object({
    productId: z.uuid(),
    persona: z
      .string()
      .trim()
      .min(5)
      .max(1000)
      .default("Mujer de 45 años interesada, pregunta el precio y si es contra entrega, y compra."),
    maxTurns: z.number().int().min(2).max(10).default(6),
    checks: z.array(z.string().max(300)).max(10).default([]),
  });

  const simError = (
    e: unknown,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => {
    if (e instanceof AiNotConfiguredError)
      return reply.code(409).send({ error: "ia_no_configurada", agent: e.agent });
    if (e instanceof SimError) return reply.code(404).send({ error: e.message });
    const status = APICallError.isInstance(e) ? e.statusCode : undefined;
    return reply.code(502).send({
      error: status === 401 || status === 403 ? "ia_api_key_invalida" : "ia_fallo",
      detail: (e as Error).message.slice(0, 300),
    });
  };

  app.post("/api/agent/chat", { preHandler: editors }, async (req, reply) => {
    const b = chatBody.safeParse(req.body);
    if (!b.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: b.error.issues });
    try {
      return await chatTurn(simDeps, req.ctx.tenantId, b.data);
    } catch (e) {
      return simError(e, reply);
    }
  });

  app.post("/api/agent/simulate", { preHandler: editors }, async (req, reply) => {
    const b = simBody.safeParse(req.body);
    if (!b.success)
      return reply.code(400).send({ error: "datos_invalidos", issues: b.error.issues });
    try {
      return await simulateConversation(simDeps, req.ctx.tenantId, b.data);
    } catch (e) {
      return simError(e, reply);
    }
  });
}
