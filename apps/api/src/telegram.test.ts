import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, hasDb, testApp } from "./test-helpers.js";

/** Telegram simulado: guarda lo enviado; token «bad» no es válido; chat «403» bloqueó al bot. */
const tg = {
  sent: [] as { chat_id: string; text: string }[],
  fetch: (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = u.split("/").pop();
    const token = u.split("/bot")[1]?.split("/")[0] ?? "";
    const json = (status: number, body: object) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (token.startsWith("bad")) return json(401, { ok: false, description: "Unauthorized" });
    if (method === "getMe") return json(200, { ok: true, result: { username: "ventas_bot" } });
    if (method === "getUpdates")
      return json(200, {
        ok: true,
        result: [{ message: { chat: { id: 555111, type: "private", first_name: "Stalin" } } }],
      });
    if (method === "sendMessage") {
      const b = JSON.parse(String(init?.body ?? "{}"));
      if (String(b.chat_id) === "403")
        return json(403, { ok: false, description: "Forbidden: bot was blocked by the user" });
      tg.sent.push({ chat_id: String(b.chat_id), text: b.text });
      return json(200, { ok: true, result: { message_id: tg.sent.length } });
    }
    return json(404, { ok: false, description: "Not Found" });
  }) as typeof fetch,
};

describe.skipIf(!hasDb)("avisos de venta por Telegram", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  let pass: (() => Promise<{ sent: number; failed: number }>) | undefined;

  beforeAll(async () => {
    app = await testApp(
      {},
      {
        telegramFetch: tg.fetch,
        onTelegramPass: (run) => {
          pass = run;
        },
      },
    );
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  it("valida el bot, prueba el chat y avisa cada venta nueva una sola vez", async () => {
    const o = await h.owner("telegram");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "27.99",
      currency: "USD",
    });
    expect(product.statusCode, product.body).toBe(201);
    const newOrder = (nombre: string) =>
      h.call(o.cookie, "POST", "/api/orders", {
        customer: {
          nombre,
          apellido: "Pérez",
          telefono: "0991112233",
          provincia: "PICHINCHA",
          ciudad: "QUITO",
          direccion: "Av. Amazonas 123",
        },
        items: [{ productId: product.json().id, quantity: 1 }],
        rateType: "CON RECAUDO",
      });

    // Token inválido: se rechaza sin guardar.
    const bad = await h.call(o.cookie, "PUT", "/api/integrations/telegram", {
      botToken: "bad:token",
      chatIds: ["555111"],
      enabled: true,
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().message).toContain("token del bot no es válido");

    // Detectar el chat que le escribió al bot y mandar una prueba.
    const chats = await h.call(o.cookie, "POST", "/api/integrations/telegram/chats", {
      botToken: "123:ok",
    });
    expect(chats.json().chats).toEqual([{ id: "555111", name: "Stalin", type: "private" }]);
    const test = await h.call(o.cookie, "POST", "/api/integrations/telegram/test", {
      botToken: "123:ok",
      chatIds: ["555111"],
    });
    expect(test.statusCode, test.body).toBe(200);
    expect(tg.sent.at(-1)?.text).toContain("Selichat conectado");

    // Venta anterior a activar: no se avisa.
    expect((await newOrder("Antes")).statusCode).toBe(201);
    await new Promise((r) => setTimeout(r, 20));

    const save = await h.call(o.cookie, "PUT", "/api/integrations/telegram", {
      botToken: "123:ok",
      chatIds: ["555111", "403"],
      enabled: true,
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ botName: "ventas_bot", enabled: true });
    const info = (await h.call(o.cookie, "GET", "/api/integrations/telegram")).json();
    expect(info).toMatchObject({ connected: true, enabled: true, botName: "ventas_bot" });
    expect(JSON.stringify(info)).not.toContain("123:ok");

    const order = await newOrder("Ana");
    expect(order.statusCode, order.body).toBe(201);
    const before = tg.sent.length;
    await pass?.();
    const msgs = tg.sent.slice(before);
    // Llega al chat que funciona; el bloqueado queda anotado, sin frenar el aviso.
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.chat_id).toBe("555111");
    expect(msgs[0]?.text).toContain("NUEVA VENTA");
    expect(msgs[0]?.text).toContain("<b>Ana Pérez</b>");
    expect(msgs[0]?.text).toContain("1× Mega Red");
    expect(msgs[0]?.text).toContain("$27.99");
    expect(msgs[0]?.text).toContain("QUITO");
    expect(msgs[0]?.text).toContain("Creada por un asesor");
    expect(msgs[0]?.text).toContain(`/panel/pedidos?pedido=${order.json().order.id}`);
    expect(msgs.some((m) => m.text.includes("Antes"))).toBe(false);

    // Otra pasada no repite el aviso; el historial del pedido lo registra.
    await pass?.();
    expect(tg.sent.length).toBe(before + 1);
    const detail = (await h.call(o.cookie, "GET", `/api/orders/${order.json().order.id}`)).json();
    const ev = detail.events.filter((e: { source: string }) => e.source === "telegram");
    expect(ev).toHaveLength(1);
    expect(ev[0].message).toContain("Aviso de venta enviado por Telegram");
    expect(ev[0].message).toContain("403");

    // Apagado: las ventas nuevas no se avisan.
    await h.call(o.cookie, "PUT", "/api/integrations/telegram", {
      chatIds: ["555111"],
      enabled: false,
    });
    await newOrder("Apagado");
    const n = tg.sent.length;
    await pass?.();
    expect(tg.sent.length).toBe(n);
  });
});
