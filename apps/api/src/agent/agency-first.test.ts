import type { CheckoutState } from "@chatea/shared";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { runAgentTurn, type TurnIO } from "./engine.js";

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

const turn = (model: MockLanguageModelV4, checkout: CheckoutState, homeCities: string[]) =>
  runAgentTurn({
    resolved: { model, temperature: 0, label: "mock" },
    prompt: { text: "Vendes un producto.", media: [] },
    hasProduct: true,
    agencyFirst: { homeCities },
    checkout,
    context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
    messages: [{ role: "user", content: "Lo quiero a domicilio" }],
    io: {
      saveCheckout: async () => {},
      handoff: async () => {},
      selectProduct: async () => false,
      findAgencies: async () => ({
        estado: "sin_ciudad",
        ciudad: null,
        totalCiudad: 0,
        agencias: [],
        nota: "",
      }),
      chooseAgency: async () => null,
    } as TurnIO,
  });

describe("agencia primero, domicilio solo en algunas ciudades", () => {
  it("el prompt ofrece la agencia primero y nombra las ciudades con domicilio", async () => {
    const { model, prompts } = modelCalling("update_order_data", { nombre: "Ana" });
    await turn(model, {}, ["Quito", "Guayaquil"]);
    const p = JSON.stringify(prompts[0]);
    expect(p).toContain("AGENCIA SERVIENTREGA PRIMERO");
    expect(p).toContain("Quito, Guayaquil");
  });

  it("en una ciudad permitida guarda la dirección (sin importar tildes)", async () => {
    const { model } = modelCalling("update_order_data", { direccion: "Av. Amazonas N34" });
    const r = await turn(model, { ciudad: "QUITO" }, ["quitó"]);
    expect(r.state.direccion).toBe("Av. Amazonas N34");
  });

  it("en otra ciudad no guarda la dirección ni deja confirmar sin agencia", async () => {
    const { model, prompts } = modelCalling("update_order_data", {
      direccion: "Calle Bolívar 12",
      ciudad: "Ambato",
    });
    const r = await turn(model, { nombre: "Ana", cantidad: "1" }, ["Quito"]);
    expect(r.state.direccion).toBeUndefined();
    expect(r.state.ciudad).toBe("Ambato");
    expect(JSON.stringify(prompts[1])).toContain("no entrega a domicilio");

    const c = modelCalling("confirm_order", {});
    const r2 = await turn(
      c.model,
      { nombre: "Ana", cantidad: "1", ciudad: "Ambato", direccion: "x" },
      ["Quito"],
    );
    expect(r2.state.etapa).not.toBe("confirmado");
  });
});
