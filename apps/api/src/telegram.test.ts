import { createDb, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { directorio } from "./carriers/agencias-geo.js";
import { agencyWhatsapp } from "./carriers/agency-info.js";
import {
  cancelMessage,
  dailySummaryMessage,
  handoffMessage,
  pickupMessage,
} from "./telegram/alerts.js";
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
      // El resumen del día depende de la hora en que corre la prueba.
      alerts: { resumen: false },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ botName: "ventas_bot", enabled: true });
    const info = (await h.call(o.cookie, "GET", "/api/integrations/telegram")).json();
    expect(info).toMatchObject({ connected: true, enabled: true, botName: "ventas_bot" });
    expect(info.alerts).toMatchObject({ ventas: true, cancelaciones: true, resumen: false });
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

    // Un asesor cancela el pedido: llega la ficha de cancelado, una sola vez.
    const cancel = await h.call(o.cookie, "PATCH", `/api/orders/${order.json().order.id}`, {
      cancel: true,
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    const c0 = tg.sent.length;
    await pass?.();
    const cmsgs = tg.sent.slice(c0);
    expect(cmsgs).toHaveLength(1);
    expect(cmsgs[0]?.text).toContain("PEDIDO CANCELADO");
    expect(cmsgs[0]?.text).toContain("<b>Ana Pérez</b>");
    expect(cmsgs[0]?.text).toContain("Lo canceló un asesor");
    expect(cmsgs[0]?.text).toContain(`/panel/pedidos?pedido=${order.json().order.id}`);
    await pass?.();
    expect(tg.sent.length).toBe(c0 + 1);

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

  it("«ya retiró» marcado por un asesor avisa al momento, una sola vez", async () => {
    const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 1 });
    try {
      const o = await h.owner("retiro-tg");
      const product = await h.call(o.cookie, "POST", "/api/products", {
        name: "Mega Red",
        price: "27.99",
        currency: "USD",
      });
      const created = await h.call(o.cookie, "POST", "/api/orders", {
        customer: {
          nombre: "Ana",
          apellido: "Pérez",
          telefono: "0991112233",
          ciudad: "QUITO",
          direccion: "Av. Amazonas 123",
        },
        items: [{ productId: product.json().id, quantity: 1 }],
        rateType: "CON RECAUDO",
      });
      const id = created.json().order.id as string;
      // Telegram se activa después de la venta: esa venta no se avisa.
      await new Promise((r) => setTimeout(r, 20));
      await h.call(o.cookie, "PUT", "/api/integrations/telegram", {
        botToken: "123:ok",
        chatIds: ["555111"],
        enabled: true,
        alerts: { resumen: false },
      });
      // Una agencia del directorio con celular.
      const ag = directorio().find((a) => agencyWhatsapp(a.telefono));
      if (!ag) throw new Error("sin agencia con celular");
      await withTenant(db, o.org.id, async (tx) => {
        const [row] = await tx.select().from(schema.orders).where(eq(schema.orders.id, id));
        await tx
          .update(schema.orders)
          .set({
            stage: "en_oficina",
            trackingCode: "1234567890",
            customer: {
              ...row?.customer,
              agencia: `${ag.nombre}---${ag.sector}---${ag.direccion}`,
            },
          })
          .where(eq(schema.orders.id, id));
        await tx.insert(schema.orderEvents).values({
          orderId: id,
          source: "dropi",
          stage: "en_oficina",
          createdAt: new Date(Date.now() - 2 * 86400_000),
        });
      });
      const before = tg.sent.length;
      const put = () => h.call(o.cookie, "PUT", `/api/orders/${id}/pickup`, { status: "retirado" });
      expect((await put()).statusCode).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      const sent = tg.sent.slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("YA RETIRÓ");
      expect(sent[0]?.text).toContain("Lo marcó un asesor");
      expect(sent[0]?.text).toContain(`https://wa.me/${agencyWhatsapp(ag.telefono)}?text=`);
      // Volver a marcarlo no repite el aviso.
      await put();
      await new Promise((r) => setTimeout(r, 100));
      expect(tg.sent.length).toBe(before + 1);
      // Se apaga para que esta tienda no se cuele en los avisos de otras pruebas.
      await h.call(o.cookie, "PUT", "/api/integrations/telegram", {
        chatIds: ["555111"],
        enabled: false,
      });
    } finally {
      await pg.end();
    }
  });
});

describe("avisos de gestión por Telegram (textos)", () => {
  const base = {
    tienda: "Mi Tienda",
    webUrl: "https://selichat.test/",
    conversationId: "conv-1",
    cliente: { nombre: "Ana <Pérez>", telefono: "593991112233" },
  };

  it("la cancelación lleva el cliente, el pedido y el enlace a la conversación", () => {
    const t = handoffMessage({
      ...base,
      motivo: "cancelacion",
      reason: "Quiere cancelar porque ya lo compró en otro lado",
      ultimo: "ya no lo quiero, cancélenlo",
      pedido: { id: "ped-1", productos: "1× Mega Red", total: "$27.99", etapa: "Guía generada" },
    });
    expect(t).toContain("QUIERE CANCELAR SU PEDIDO");
    expect(t).toContain("Ana &lt;Pérez&gt;");
    expect(t).toContain("📲 991112233");
    expect(t).toContain("1× Mega Red · $27.99 · Guía generada");
    expect(t).toContain("«ya no lo quiero, cancélenlo»");
    expect(t).toContain('href="https://selichat.test/panel/inbox?c=conv-1"');
    expect(t).toContain('href="https://selichat.test/panel/pedidos?pedido=ped-1"');
  });

  it("queja y paso a humano tienen su propio título", () => {
    expect(handoffMessage({ ...base, motivo: "queja", reason: "" })).toContain("QUEJA");
    const h = handoffMessage({ ...base, motivo: "asesor", reason: "", pedido: null });
    expect(h).toContain("PIDE HABLAR CON UN ASESOR");
    expect(h).not.toContain("Ver pedido");
  });

  it("solo los celulares de la agencia tienen enlace de WhatsApp", () => {
    expect(agencyWhatsapp("0998995647")).toBe("593998995647");
    expect(agencyWhatsapp("09-92182721")).toBe("593992182721");
    expect(agencyWhatsapp("+593 99 899 5647")).toBe("593998995647");
    expect(agencyWhatsapp("03-3732000 EXT 3300")).toBeNull();
    expect(agencyWhatsapp("03-2423040")).toBeNull();
    expect(agencyWhatsapp("")).toBeNull();
  });

  it("«ya retiró» trae la guía, el cobro y el mensaje listo para la agencia", () => {
    const order = {
      id: "ped-7",
      conversationId: "conv-7",
      customer: { nombre: "Ana", apellido: "Pérez", telefono: "0991112233" },
      items: [{ quantity: 1, name: "Mega Red", variant: null }],
      total: "27.99",
      rateType: "CON RECAUDO",
      trackingCode: "1234567890",
      carrier: "SERVIENTREGA",
    } as unknown as Parameters<typeof pickupMessage>[0];
    const base = {
      tienda: "Mi Tienda",
      webUrl: "https://selichat.test",
      source: "ia" as const,
      fecha: "14/12",
    };
    const t = pickupMessage(order, {
      ...base,
      kind: "retirado",
      agencia: { nombre: "Servientrega Ambato Centro", whatsapp: "593998995647" },
    });
    expect(t).toContain("YA RETIRÓ · FALTA QUE SERVIENTREGA LO ACTUALICE</b> · Mi Tienda");
    expect(t).toContain("<b>Ana Pérez</b>");
    expect(t).toContain("Guía 1234567890");
    expect(t).toContain("contra entrega");
    expect(t).toContain("Servientrega Ambato Centro");
    expect(t).toContain("Lo dijo el cliente en el chat");
    expect(t).toContain('href="https://selichat.test/panel/inbox?c=conv-7"');
    expect(t).toContain("https://wa.me/593998995647?text=");
    expect(decodeURIComponent(t)).toContain(
      "el cliente Ana Pérez retiró el paquete con guía N° 1234567890 el 14/12",
    );
    // Agencia sin celular: sin enlace y lo avisa.
    const fijo = pickupMessage(order, {
      ...base,
      kind: "retirado",
      agencia: { nombre: "Servientrega Tena", whatsapp: null },
    });
    expect(fijo).not.toContain("wa.me");
    expect(fijo).toContain("no tiene WhatsApp registrado");
    // La foto del comprobante llega como otro aviso.
    const foto = pickupMessage(order, { ...base, kind: "foto", agencia: null });
    expect(foto).toContain("COMPROBANTE DE RETIRO");
    expect(foto).toContain("envió la foto de su retiro");
  });

  it("el pedido cancelado dice quién lo canceló y enlaza la conversación", () => {
    const order = {
      id: "ped-9",
      conversationId: "conv-9",
      customer: { nombre: "Luis", apellido: "Mora", telefono: "0991112233", ciudad: "QUITO" },
      items: [{ quantity: 2, name: "Mega Red", variant: null }],
      total: "55.98",
    } as unknown as Parameters<typeof cancelMessage>[0];
    const t = cancelMessage(
      order,
      { source: "dropi", rawStatus: "CANCELADO", message: "CANCELADO · guía 123" },
      { tienda: "Mi Tienda", webUrl: "https://selichat.test/" },
    );
    expect(t).toContain("PEDIDO CANCELADO</b> · Mi Tienda");
    expect(t).toContain("<b>Luis Mora</b>");
    expect(t).toContain("2× Mega Red · $55.98");
    expect(t).toContain("Cancelado en Dropi");
    expect(t).toContain('href="https://selichat.test/panel/inbox?c=conv-9"');
    expect(t).toContain('href="https://selichat.test/panel/pedidos?pedido=ped-9"');
  });

  it("el resumen del día muestra ventas, leads y pendientes", () => {
    const t = dailySummaryMessage(
      {
        ventas: 3,
        total: 83.97,
        porOrigen: { ia: 2, web: 1, humano: 0 },
        leadsNuevos: 12,
        cancelados: 1,
        porAtender: 2,
        novedades: 1,
      },
      { tienda: "Mi Tienda", webUrl: "https://selichat.test", day: "2026-12-12" },
    );
    expect(t).toContain("Resumen del día</b> 12/12/2026");
    expect(t).toContain("Ventas: <b>3</b> · $83.97");
    expect(t).toContain("🤖 IA 2 · 🌐 Web 1");
    expect(t).toContain("Leads nuevos: <b>12</b> · conversión 25%");
    expect(t).toContain("Chats esperando a un asesor: <b>2</b>");
    expect(t).toContain("Pedidos con novedad: <b>1</b>");
  });
});
