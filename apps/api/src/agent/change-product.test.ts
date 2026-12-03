import type { CheckoutState } from "@chatea/shared";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { findKeyword } from "../whatsapp/service.js";
import { otherProductsPrompt, runAgentTurn, type TurnIO } from "./engine.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

/** Modelo que llama una herramienta y luego responde; guarda lo que vio. */
function modelCalling(toolName: string, input: object) {
  const prompts: unknown[] = [];
  let n = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async (o) => {
      prompts.push(o.prompt);
      n++;
      if (n === 1)
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "c1",
              toolName,
              input: JSON.stringify(input),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
          usage,
          warnings: [],
        };
      return {
        content: [{ type: "text" as const, text: "ok" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage,
        warnings: [],
      };
    },
  });
  return { model, prompts };
}

const NEW_ID = "7d3f1c2a-5b6e-4f80-9a1b-2c3d4e5f6a7b";

function turn(model: MockLanguageModelV4, checkout: CheckoutState, exists = true) {
  const selected: string[] = [];
  const saved: CheckoutState[] = [];
  const run = runAgentTurn({
    resolved: { model, temperature: 0, label: "mock" },
    prompt: {
      text: "Vendes Mega Red.",
      media: [{ kind: "image", url: "https://x/mega.jpg", caption: "Mega Red" }],
    },
    hasProduct: true,
    checkout,
    context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
    messages: [{ role: "user", content: "Mejor quiero el colágeno" }],
    io: {
      saveCheckout: async (s) => {
        saved.push(s);
      },
      handoff: async () => {},
      selectProduct: async (id) => {
        selected.push(id);
        return exists;
      },
    } as TurnIO,
  });
  return { run, selected, saved };
}

describe("palabras clave del primer mensaje", () => {
  const kws = [
    { id: "mega", value: "Mega Red" },
    { id: "interes", value: "me interesa el Mega Red" },
    { id: "col", value: "colágeno" },
    { id: "omega", value: "omega" },
    { id: "gel", value: "gel" },
  ];
  it("no distingue tildes, mayúsculas ni signos", () => {
    expect(findKeyword("¡Hola! Info del COLAGENO por favor", kws)?.id).toBe("col");
    expect(findKeyword("mega-red?", kws)?.id).toBe("mega");
  });
  it("gana la coincidencia más larga", () => {
    expect(findKeyword("Hola, me interesa el mega red", kws)?.id).toBe("interes");
  });
  it("solo coincide con palabras completas, aceptando el plural", () => {
    expect(findKeyword("quiero omega 3", kws)?.id).toBe("omega");
    expect(findKeyword("tienen omegas?", kws)?.id).toBe("omega");
    expect(findKeyword("precio de los colágenos", kws)?.id).toBe("col");
    expect(findKeyword("tienen geles?", kws)?.id).toBe("gel");
    expect(findKeyword("megared", kws)).toBeNull();
    expect(findKeyword("soy de los angeles", kws)).toBeNull();
  });
  it("mensaje vacío o sin coincidencias", () => {
    expect(findKeyword("", kws)).toBeNull();
    expect(findKeyword("👍", kws)).toBeNull();
    expect(findKeyword("hola buenas", kws)).toBeNull();
  });
});

describe("cambio de producto a mitad de la conversación", () => {
  it("el prompt lista los otros productos y explica cuándo cambiar", () => {
    const p = otherProductsPrompt([
      {
        id: "p2",
        name: "Colágeno",
        description: "Piel y articulaciones.",
        price: "24.00",
        currency: "USD",
      },
    ]);
    expect(p).toContain("id=p2 | Colágeno — Piel y articulaciones. | 24.00 USD");
    expect(p).toContain("change_product");
    expect(otherProductsPrompt([])).toBe("");
  });

  it("cambia el producto, borra la cantidad y la variante, conserva el cliente", async () => {
    const { model, prompts } = modelCalling("change_product", { productId: NEW_ID });
    const t = turn(model, {
      nombre: "Ana Pérez",
      ciudad: "Quito",
      cantidad: "2 unidades - oferta $50",
      variante: "Fresa",
      etapa: "datos",
    });
    const r = await t.run;
    expect(t.selected).toEqual([NEW_ID]);
    expect(r.state.nombre).toBe("Ana Pérez");
    expect(r.state.ciudad).toBe("Quito");
    expect(r.state.cantidad).toBeUndefined();
    expect(r.state.variante).toBeUndefined();
    expect(t.saved.at(-1)?.cantidad).toBeUndefined();
    expect(JSON.stringify(prompts[1])).toContain("Producto cambiado");
  });

  it("después de cambiar no envía recursos del producto anterior", async () => {
    let n = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        n++;
        const call = (toolName: string, input: object) => ({
          content: [
            {
              type: "tool-call" as const,
              toolCallId: `c${n}`,
              toolName,
              input: JSON.stringify(input),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
          usage,
          warnings: [],
        });
        if (n === 1) return call("change_product", { productId: NEW_ID });
        if (n === 2) return call("send_media", { resource: 1 });
        return {
          content: [{ type: "text" as const, text: "ok" }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    const r = await turn(model, {}).run;
    expect(r.outbox).toEqual([]);
  });

  it("no cambia un pedido ya confirmado", async () => {
    const { model, prompts } = modelCalling("change_product", { productId: NEW_ID });
    const t = turn(model, { nombre: "Ana", cantidad: "1", etapa: "confirmado" });
    const r = await t.run;
    expect(t.selected).toEqual([]);
    expect(r.state.cantidad).toBe("1");
    expect(JSON.stringify(prompts[1])).toContain("ya está confirmado");
  });

  it("producto inexistente: no toca el pedido", async () => {
    const { model } = modelCalling("change_product", { productId: NEW_ID });
    const t = turn(model, { cantidad: "1" }, false);
    const r = await t.run;
    expect(r.state.cantidad).toBe("1");
    expect(t.saved).toEqual([]);
  });
});
