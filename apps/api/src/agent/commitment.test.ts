import type { CheckoutState } from "@chatea/shared";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import type { DropiApi, DropiFingerprint } from "../dropi/client.js";
import { lowDeliveryBuyer } from "../orders/service.js";
import { runAgentTurn, type TurnInput, type TurnIO } from "./engine.js";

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

const checkout: CheckoutState = {
  nombre: "Ana",
  apellido: "Pérez",
  telefono: "0991112233",
  cantidad: "1",
  provincia: "Pichincha",
  ciudad: "Quito",
  direccion: "Av. Amazonas N34",
  referencia: "Casa azul",
};

const turn = (
  model: MockLanguageModelV4,
  io: Partial<TurnIO>,
  order: TurnInput["order"] = null,
  state: CheckoutState = checkout,
) =>
  runAgentTurn({
    resolved: { model, temperature: 0, label: "mock" },
    prompt: { text: "Vendes un producto.", media: [] },
    hasProduct: true,
    order,
    checkout: state,
    context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
    messages: [{ role: "user", content: "Sí, confirmo" }],
    io: {
      saveCheckout: async () => {},
      handoff: async () => {},
      selectProduct: async () => false,
      ...io,
    } as TurnIO,
  });

const fp = (d: number | null, r: number | null, found = true): DropiFingerprint => ({
  found,
  buyerType: "Comprador",
  riskLabel: "Riesgo alto",
  deliveryProbability: d,
  returnProbability: r,
  message: "",
});
const client = (f: DropiFingerprint) => ({ fingerprint: async () => f }) as unknown as DropiApi;

describe("compromiso de entrega por huella", () => {
  it("solo se activa con datos y por debajo del % de la tienda", async () => {
    const rules = { enabled: true, maxDeliveryRate: 50 };
    expect(await lowDeliveryBuyer(client(fp(30, 60)), "099", rules)).toEqual({
      deliveryRate: 30,
      returnRate: 60,
      label: "Riesgo alto",
    });
    expect(await lowDeliveryBuyer(client(fp(0, 40)), "099", rules)).toMatchObject({
      deliveryRate: 0,
    });
    expect(await lowDeliveryBuyer(client(fp(80, 10)), "099", rules)).toBeNull();
    expect(await lowDeliveryBuyer(client(fp(50, 30)), "099", rules)).toBeNull();
    expect(await lowDeliveryBuyer(client(fp(0, 0)), "099", rules)).toBeNull(); // sin datos
    expect(await lowDeliveryBuyer(client(fp(null, null, false)), "099", rules)).toBeNull();
    expect(
      await lowDeliveryBuyer(client(fp(30, 60)), "099", { ...rules, enabled: false }),
    ).toBeNull();
    expect(
      await lowDeliveryBuyer(client(fp(60, 30)), "099", { ...rules, maxDeliveryRate: 70 }),
    ).toMatchObject({ deliveryRate: 60 });
  });

  it("al confirmar con huella baja, la IA recibe la indicación de pedir compromiso", async () => {
    const { model, prompts } = modelCalling("confirm_order", {});
    let asked = 0;
    const r = await turn(model, {
      lowDelivery: async () => {
        asked++;
        return { entregas: 30 };
      },
    });
    expect(r.state.etapa).toBe("confirmado");
    expect(asked).toBe(1);
    const toolResult = JSON.stringify(prompts[1]);
    expect(toolResult).toContain('"compromiso":"IMPORTANTE');
    expect(toolResult).toContain("recibir el pedido");
    expect(toolResult).not.toContain("30%");
  });

  it("si retira en agencia, le pide comprometerse a retirarlo", async () => {
    const { model, prompts } = modelCalling("confirm_order", {});
    await turn(model, { lowDelivery: async () => ({ entregas: 20 }) }, null, {
      ...checkout,
      agencia: "AMBATO_HUACHI CHICO",
    });
    expect(JSON.stringify(prompts[1])).toContain("retirar el pedido en la agencia");
  });

  it("con buena huella (o sin consulta) confirma sin pedir compromiso", async () => {
    const a = modelCalling("confirm_order", {});
    await turn(a.model, { lowDelivery: async () => null });
    expect(JSON.stringify(a.prompts[1])).not.toContain('"compromiso":');
    const b = modelCalling("confirm_order", {});
    await turn(b.model, {});
    expect(JSON.stringify(b.prompts[1])).not.toContain('"compromiso":');
  });

  it("en los turnos siguientes sigue persuadiendo hasta que el pedido se entrega", async () => {
    const base = {
      dropiOrderId: "1",
      trackingCode: null,
      carrier: null,
      total: "29.99",
      currency: "USD",
      compromiso: true,
    };
    const a = modelCalling("update_order_data", {});
    await turn(a.model, {}, { ...base, stage: "en_transito" });
    expect(JSON.stringify(a.prompts[0])).toContain("Compromiso de entrega");
    const b = modelCalling("update_order_data", {});
    await turn(b.model, {}, { ...base, stage: "entregado" });
    expect(JSON.stringify(b.prompts[0])).not.toContain("Compromiso de entrega");
  });
});
