import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { RECEIVED_PRODUCT_PROMPT, runAgentTurn, type TurnInput, type TurnIO } from "./engine.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

/** Corre un turno y devuelve el texto de sistema que vio el modelo. */
async function systemSeen(stage: string, kind: "anthropic" | "openai_compatible") {
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (o) => {
      prompts.push(o.prompt);
      return {
        content: [{ type: "text" as const, text: "ok" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage,
        warnings: [],
      };
    },
  });
  const order: TurnInput["order"] = {
    stage,
    dropiOrderId: "1",
    trackingCode: "1800",
    carrier: "SERVIENTREGA",
    total: "27.99",
    currency: "USD",
  };
  await runAgentTurn({
    resolved: { model, temperature: 0, label: "mock", kind },
    prompt: { text: "Vendes un producto.", media: [] },
    hasProduct: true,
    order,
    checkout: {},
    context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
    messages: [{ role: "user", content: "¿cómo me tomo el que vino de regalo?" }],
    io: {
      saveCheckout: async () => {},
      handoff: async () => {},
      selectProduct: async () => false,
    } as unknown as TurnIO,
  });
  return JSON.stringify(prompts[0]);
}

describe("posventa: foto del producto recibido", () => {
  const rule = "Nunca inventes dosis";
  it("con pedido entregado o en agencia y un modelo que ve fotos, lleva la regla", async () => {
    expect(RECEIVED_PRODUCT_PROMPT).toContain(rule);
    expect(await systemSeen("entregado", "anthropic")).toContain(rule);
    expect(await systemSeen("en_oficina", "anthropic")).toContain(rule);
  });

  it("sin la regla antes de que llegue el paquete o si el modelo no ve fotos", async () => {
    expect(await systemSeen("en_transito", "anthropic")).not.toContain(rule);
    expect(await systemSeen("entregado", "openai_compatible")).not.toContain(rule);
  });
});
