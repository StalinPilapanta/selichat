import {
  DEFAULT_LOCAL_DELIVERY,
  missingCheckoutFields,
  type StoreLocation,
  storeBlock,
} from "@chatea/shared";
import { MockLanguageModelV4 } from "ai/test";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type LocalTurn, localDeliveryText, runAgentTurn } from "./agent/engine.js";
import { client, hasDb, testApp } from "./test-helpers.js";

const LOCAL: StoreLocation = {
  nombre: "Selichat Store",
  direccion: "Av. Amazonas N24-15 y Colón, Quito",
  referencia: "frente al parque",
  horario: "Lun–Vie 09:00–18:00",
  telefono: "099 999 9999",
  mapaUrl: "https://maps.google.com/?q=-0.2,-78.5",
};

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Modelo falso que llama las herramientas en orden y termina con un texto. */
function scripted(steps: [string, object][]) {
  let n = 0;
  const seen = { system: "", tools: "", results: [] as unknown[] };
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      if (n === 0) {
        seen.system = JSON.stringify(opts.prompt);
        seen.tools = JSON.stringify(opts.tools ?? []);
      }
      if (n > 0) seen.results.push(opts.prompt.at(-1));
      const s = steps[n++];
      if (!s)
        return {
          content: [{ type: "text" as const, text: "Listo" }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage,
          warnings: [],
        };
      return {
        content: [
          {
            type: "tool-call" as const,
            toolCallId: `t${n}`,
            toolName: s[0],
            input: JSON.stringify(s[1]),
          },
        ],
        finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
        usage,
        warnings: [],
      };
    },
  });
  return { model, seen };
}

const turn = (model: MockLanguageModelV4, local: LocalTurn | null, stockOk = true) =>
  runAgentTurn({
    resolved: { model, temperature: 0, label: "mock" },
    prompt: { text: "Vende", media: [] },
    local,
    hasProduct: true,
    checkout: {},
    context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
    messages: [{ role: "user", content: "Quiero dos" }],
    io: {
      saveCheckout: async () => {},
      handoff: async () => {},
      selectProduct: async () => true,
      checkStock: async () => ({ ok: stockOk, pide: 2, disponible: stockOk ? 10 : 1 }),
    },
  });

describe("inventario propio: reglas del pedido", () => {
  const all = { local: true, domicilio: true, agencia: true };

  it("con retiro en el local no pide ciudad ni dirección", () => {
    const soloLocal = { local: true, domicilio: false, agencia: false };
    expect(missingCheckoutFields({}, { local: soloLocal })).toEqual(["nombre", "cantidad"]);
    // Varias formas de entrega: primero hay que elegir una.
    expect(missingCheckoutFields({ nombre: "Ana", cantidad: "2" }, { local: all })).toEqual([
      "entrega",
    ]);
    expect(
      missingCheckoutFields({ nombre: "Ana", cantidad: "2", entrega: "domicilio" }, { local: all }),
    ).toEqual(["ciudad", "direccion"]);
    expect(
      missingCheckoutFields({ nombre: "Ana", cantidad: "2", entrega: "agencia" }, { local: all }),
    ).toEqual(["agencia"]);
    expect(
      missingCheckoutFields({ nombre: "Ana", cantidad: "2", entrega: "local" }, { local: all }),
    ).toEqual([]);
    // Dropshipping sigue igual.
    expect(missingCheckoutFields({ nombre: "Ana", cantidad: "2" })).toEqual([
      "ciudad",
      "direccion",
    ]);
  });

  it("ficha del local y texto de entrega con el cargo del envío", () => {
    const ficha = storeBlock(LOCAL);
    expect(ficha).toBe(
      "🏪 *Selichat Store*\n📍 Av. Amazonas N24-15 y Colón, Quito (frente al parque)\n🕘 Lun–Vie 09:00–18:00\n📞 099 999 9999\n🗺️ https://maps.google.com/?q=-0.2,-78.5",
    );
    const l: LocalTurn = {
      delivery: { ...DEFAULT_LOCAL_DELIVERY, domicilio: true },
      ficha,
      currency: "USD",
      stock: 5,
    };
    expect(localDeliveryText({ entrega: "local" }, l)).toBe(
      `Te lo guardamos por 48 horas. Lo retiras en 👇\n${ficha}`,
    );
    expect(
      localDeliveryText({ entrega: "domicilio", direccion: "Calle 1", ciudad: "Quito" }, l),
    ).toBe(
      "🏠 Te lo enviamos a: Calle 1, Quito\n🚚 Los envíos tienen un costo extra según la zona; te lo confirmamos antes de despachar.",
    );
    const fijo = { ...l, delivery: { ...l.delivery, costoEnvio: "3.5" } };
    expect(localDeliveryText({ entrega: "domicilio", direccion: "Calle 1" }, fijo)).toContain(
      "El envío tiene un costo de 3.50 USD.",
    );
  });

  it("el bot pregunta la forma de entrega, revisa el stock y confirma con la ficha", async () => {
    const local: LocalTurn = {
      delivery: { ...DEFAULT_LOCAL_DELIVERY, domicilio: true },
      ficha: storeBlock(LOCAL),
      currency: "USD",
      stock: 10,
    };
    const { model, seen } = scripted([
      ["update_order_data", { nombre: "Ana Pérez", cantidad: "2", entrega: "local" }],
      ["confirm_order", {}],
    ]);
    const t = await turn(model, local);
    expect(seen.system).toContain("propio inventario");
    expect(seen.system).toContain("cómo prefiere recibirlo");
    expect(seen.system).toContain("Stock disponible del producto: 10 unidades");
    expect(t.state).toMatchObject({ entrega: "local", etapa: "confirmado" });
    expect(JSON.stringify(seen.results.at(-1))).toContain("Selichat Store");
  });

  it("sin stock suficiente no confirma", async () => {
    const local: LocalTurn = {
      delivery: DEFAULT_LOCAL_DELIVERY,
      ficha: storeBlock(LOCAL),
      currency: "USD",
      stock: 1,
    };
    const { model, seen } = scripted([
      ["update_order_data", { nombre: "Ana Pérez", cantidad: "2" }],
      ["confirm_order", {}],
    ]);
    const t = await turn(model, local, false);
    expect(JSON.stringify(seen.results.at(-1))).toContain("Solo quedan 1 unidades");
    expect(t.state.etapa).not.toBe("confirmado");
  });

  it("dropshipping: el bot no ve la forma de entrega ni el flujo de inventario propio", async () => {
    const { model, seen } = scripted([]);
    await turn(model, null);
    expect(seen.system).not.toContain("propio inventario");
    expect(seen.tools).not.toContain('"entrega"');
  });
});

describe.skipIf(!hasDb)("inventario propio: tienda, stock y pedidos", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;

  beforeAll(async () => {
    app = await testApp();
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  const customer = { nombre: "Ana", apellido: "Pérez", telefono: "0991112233" };

  it("aparta, vende, cancela y libera el stock sin tocar a las tiendas de Dropi", async () => {
    const o = await h.owner("propio");
    // Por defecto la tienda es dropshipping.
    const def = await h.call(o.cookie, "GET", "/api/settings/store");
    expect(def.json()).toMatchObject({ inventoryMode: "dropshipping", locationReady: false });

    // Retiro en el local sin ficha del local: no se guarda.
    const sinLocal = await h.call(o.cookie, "PUT", "/api/settings/store", {
      inventoryMode: "propio",
      location: {},
      delivery: { local: true },
    });
    expect(sinLocal.statusCode).toBe(400);
    const saved = await h.call(o.cookie, "PUT", "/api/settings/store", {
      inventoryMode: "propio",
      location: LOCAL,
      delivery: { local: true, domicilio: true, horasApartado: 24 },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      inventoryMode: "propio",
      locationReady: true,
      delivery: { local: true, domicilio: true, agencia: false, horasApartado: 24 },
    });

    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Drenaje",
      price: "20",
      currency: "USD",
    });
    expect(product.statusCode, product.body).toBe(201);
    const pid = product.json().id as string;
    const stockOf = async () =>
      (await h.call(o.cookie, "GET", `/api/products/${pid}/stock`)).json() as {
        stock: number | null;
        movements: { reason: string; delta: number; balance: number }[];
      };
    // Sin control de stock: no se puede sumar una entrada.
    const sinControl = await h.call(o.cookie, "POST", `/api/products/${pid}/stock`, { delta: 3 });
    expect(sinControl.statusCode).toBe(409);
    await h.call(o.cookie, "POST", `/api/products/${pid}/stock`, { set: 5 });
    await h.call(o.cookie, "POST", `/api/products/${pid}/stock`, { delta: 2, reason: "entrada" });
    expect((await stockOf()).stock).toBe(7);

    // Retiro en el local: sin ciudad ni dirección, nace apartado y aparta 2 unidades.
    const pickup = await h.call(o.cookie, "POST", "/api/orders", {
      customer,
      entrega: "local",
      items: [{ productId: pid, quantity: 2 }],
      upload: true,
    });
    expect(pickup.statusCode, pickup.body).toBe(201);
    const pickupId = pickup.json().order.id as string;
    expect(pickup.json()).toMatchObject({ result: null, order: { stage: "apartado" } });
    expect((await stockOf()).stock).toBe(5);

    // «Enviado» no aplica a un retiro en el local; «Vendido» sí y no cambia el stock.
    const enviado = await h.call(o.cookie, "POST", `/api/orders/${pickupId}/own-stock`, {
      action: "enviado",
    });
    expect(enviado.statusCode).toBe(409);
    const vendido = await h.call(o.cookie, "POST", `/api/orders/${pickupId}/own-stock`, {
      action: "vendido",
    });
    expect(vendido.json()).toMatchObject({ ok: true, stage: "entregado", notified: false });
    expect((await stockOf()).stock).toBe(5);

    // A domicilio: por entregar → enviado con guía.
    const home = await h.call(o.cookie, "POST", "/api/orders", {
      customer: { ...customer, ciudad: "Quito", direccion: "Calle 1 y Calle 2" },
      entrega: "domicilio",
      items: [{ productId: pid, quantity: 1 }],
    });
    expect(home.json().order.stage).toBe("por_entregar");
    const homeId = home.json().order.id as string;
    const shipped = await h.call(o.cookie, "POST", `/api/orders/${homeId}/own-stock`, {
      action: "enviado",
      trackingCode: "ABC123",
      carrier: "Motorizado",
    });
    expect(shipped.json()).toMatchObject({ stage: "en_transito" });
    const detail = await h.call(o.cookie, "GET", `/api/orders/${homeId}`);
    expect(detail.json()).toMatchObject({ trackingCode: "ABC123", carrier: "MOTORIZADO" });
    expect((await stockOf()).stock).toBe(4);

    // No vino: cancelar libera lo apartado (una sola vez).
    const noVino = await h.call(o.cookie, "POST", "/api/orders", {
      customer,
      entrega: "local",
      items: [{ productId: pid, quantity: 3 }],
    });
    const noVinoId = noVino.json().order.id as string;
    expect((await stockOf()).stock).toBe(1);
    const cancel = await h.call(o.cookie, "PATCH", `/api/orders/${noVinoId}`, { cancel: true });
    expect(cancel.statusCode, cancel.body).toBe(200);
    await h.call(o.cookie, "PATCH", `/api/orders/${noVinoId}`, { cancel: true });
    const after = await stockOf();
    expect(after.stock).toBe(4);
    expect(after.movements.map((m) => m.reason)).toEqual([
      "liberado",
      "apartado",
      "apartado",
      "apartado",
      "entrada",
      "ajuste",
    ]);

    // Otra tienda en dropshipping: el pedido sigue el flujo de Dropi de siempre.
    const d = await h.owner("dropi");
    const dp = await h.call(d.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "27.99",
      currency: "USD",
    });
    const dropiOrder = await h.call(d.cookie, "POST", "/api/orders", {
      customer: { ...customer, ciudad: "Quito", direccion: "Av. Amazonas 123" },
      items: [{ productId: dp.json().id, quantity: 1 }],
    });
    expect(dropiOrder.json().order.stage).toBe("pendiente_subida");
    // Sin dirección sigue siendo obligatoria fuera del retiro en el local.
    const sinDir = await h.call(d.cookie, "POST", "/api/orders", {
      customer,
      items: [{ productId: dp.json().id, quantity: 1 }],
    });
    expect(sinDir.statusCode).toBe(400);
    // Y no se puede usar «vendido» en un pedido de Dropi pendiente.
    const wrong = await h.call(
      d.cookie,
      "POST",
      `/api/orders/${dropiOrder.json().order.id}/own-stock`,
      { action: "vendido" },
    );
    expect(wrong.statusCode).toBe(409);
  });
});
