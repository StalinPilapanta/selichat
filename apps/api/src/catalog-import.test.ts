import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";
import { cleanMoney } from "./routes/ai.js";
import { client, hasDb, testApp, WEB } from "./test-helpers.js";

const extracted = {
  products: [
    {
      name: "Crema de manos",
      description: "Con aloe.",
      price: "$4,50",
      offers: [{ quantity: 3, totalPrice: "12", label: "3x" }],
      photo: 1,
    },
    { name: "Jabón de avena", description: "", price: "", offers: [], photo: 0 },
    { name: "  ", description: "", price: "1", offers: [], photo: 0 },
  ],
};

describe.skipIf(!hasDb)("Catálogo desde foto o PDF", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  let kind: "anthropic" | "xai" | undefined = "anthropic";
  let seen = "";
  const uploadDir = resolve(loadEnv({ ...process.env, NODE_ENV: "test" }).UPLOAD_DIR);

  beforeAll(async () => {
    app = await testApp(
      {},
      {
        resolveModel: async () => {
          const m = new MockLanguageModelV4({
            doGenerate: async (o) => {
              seen = JSON.stringify(o.prompt);
              return {
                content: [{ type: "text", text: JSON.stringify(extracted) }],
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
              };
            },
          });
          return { model: m, temperature: 0, label: "mock/test", ...(kind ? { kind } : {}) };
        },
      },
    );
    h = client(app);
  });
  afterAll(async () => app.close());

  async function put(tenant: string, ext: "jpg" | "pdf") {
    const name = `${crypto.randomUUID()}.${ext}`;
    await mkdir(join(uploadDir, tenant), { recursive: true });
    await writeFile(join(uploadDir, tenant, name), ext === "pdf" ? "%PDF-1.4 prueba" : "jpg");
    return `${WEB}/api/files/${tenant}/${name}`;
  }

  it("lee foto y PDF, limpia precios y crea los productos en bloque", async () => {
    const o = await h.owner("catimp");
    const foto = await put(o.org.id, "jpg");
    const pdf = await put(o.org.id, "pdf");
    const r = await h.call(o.cookie, "POST", "/api/ai/extract-catalog", {
      files: [foto, pdf],
      notes: "Solo la página de cremas",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(seen).toContain("application/pdf");
    expect(seen).toContain("Solo la página de cremas");
    const { products } = r.json();
    expect(products).toEqual([
      {
        name: "Crema de manos",
        description: "Con aloe.",
        price: "4.50",
        offers: [{ quantity: 3, totalPrice: "12", label: "3x" }],
        imageUrl: foto,
      },
      { name: "Jabón de avena", description: "", price: "", offers: [], imageUrl: null },
    ]);

    const bulk = await h.call(o.cookie, "POST", "/api/products/bulk", {
      products: [
        { ...products[0], currency: "USD" },
        { ...products[1], price: "3", currency: "USD" },
      ],
    });
    expect(bulk.statusCode, bulk.body).toBe(201);
    expect(bulk.json().created).toBe(2);
    const list = (await h.call(o.cookie, "GET", "/api/products")).json();
    expect(list.map((p: { name: string }) => p.name).sort()).toEqual([
      "Crema de manos",
      "Jabón de avena",
    ]);
    // Sin precio no se crea (el panel obliga a completarlo).
    const sinPrecio = await h.call(o.cookie, "POST", "/api/products/bulk", {
      products: [{ name: "X", price: "", currency: "USD" }],
    });
    expect(sinPrecio.statusCode).toBe(400);
  });

  it("solo archivos de la propia tienda; PDF solo con modelos que lo leen", async () => {
    const a = await h.owner("catimp2");
    const b = await h.owner("catimp3");
    const ajeno = await put(b.org.id, "jpg");
    const r = await h.call(a.cookie, "POST", "/api/ai/extract-catalog", { files: [ajeno] });
    expect(r.statusCode).toBe(400);
    const traversal = await h.call(a.cookie, "POST", "/api/ai/extract-catalog", {
      files: [`${WEB}/api/files/${a.org.id}/../../etc/passwd`],
    });
    expect(traversal.statusCode).toBe(400);

    kind = "xai";
    const pdf = await put(a.org.id, "pdf");
    const noPdf = await h.call(a.cookie, "POST", "/api/ai/extract-catalog", { files: [pdf] });
    expect(noPdf.statusCode).toBe(409);
    expect(noPdf.json().error).toBe("ia_sin_pdf");
    kind = undefined;
    const sinVision = await h.call(a.cookie, "POST", "/api/ai/extract-catalog", {
      files: [await put(a.org.id, "jpg")],
    });
    expect(sinVision.json().error).toBe("ia_sin_vision");
    kind = "anthropic";
  });

  it("limpia precios en formatos latinos", () => {
    expect(cleanMoney("$12,50")).toBe("12.50");
    expect(cleanMoney("1.250,00")).toBe("1250.00");
    expect(cleanMoney("1,250")).toBe("1250");
    expect(cleanMoney("USD 27.99")).toBe("27.99");
    expect(cleanMoney("consultar")).toBe("");
  });
});
