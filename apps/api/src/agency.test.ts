import { createDb, schema, withTenant } from "@chatea/db";
import { agencyDays } from "@chatea/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgencyOrder } from "./orders/agency.js";
import { agencySummary } from "./orders/agency.js";
import { pickupStopsReminder } from "./orders/notify.js";
import { agencyMessage } from "./telegram/sales.js";
import { client, hasDb, testApp } from "./test-helpers.js";

const DAY = 86400_000;

const row = (over: Partial<AgencyOrder>): AgencyOrder => ({
  id: "1",
  conversationId: null,
  name: "Ana Pérez",
  phone: "991112233",
  contactPhone: null,
  product: "Mega Red x2",
  total: "38.00",
  currency: "USD",
  cashOnDelivery: true,
  trackingCode: "1800",
  agencyName: "Servientrega Tena Principal",
  agencyInfo: "",
  city: "TENA",
  arrivedAt: null,
  days: 1,
  left: 6,
  status: "sin_contactar",
  note: "",
  promisedFor: null,
  photoMessageId: null,
  agencyWhatsapp: null,
  notices: 0,
  lastNoticeAt: null,
  reply: null,
  ...over,
});

describe("pedidos en agencia: reglas", () => {
  it("días en agencia y días que quedan antes de la devolución (7)", () => {
    const now = Date.parse("2026-12-10T15:00:00Z");
    expect(agencyDays(new Date(now - 5 * DAY - 3600_000), now)).toEqual({ days: 5, left: 2 });
    expect(agencyDays(new Date(now - 3600_000), now)).toEqual({ days: 0, left: 7 });
    // Pasado el plazo no hay días negativos.
    expect(agencyDays(new Date(now - 9 * DAY), now)).toEqual({ days: 9, left: 0 });
    expect(agencyDays(null, now)).toEqual({ days: null, left: null });
  });

  it("resumen y mensaje de Telegram", () => {
    const list = [
      row({ id: "a", days: 6, left: 1, status: "no_contesta", name: "Luis Barrera" }),
      row({ id: "b", days: 3, left: 4, status: "confirmo", total: "27.99" }),
      row({ id: "c", days: 1, left: 6, cashOnDelivery: false, total: "40.00" }),
      // Ya no lo quiere: no cuenta como riesgo ni como valor por cobrar.
      row({ id: "d", days: 6, left: 1, status: "no_quiere", total: "99.00" }),
      // Ya retiró (falta Servientrega): no es riesgo, pero su cobro sigue pendiente.
      row({ id: "e", days: 6, left: 1, status: "retirado", total: "50.00" }),
    ];
    expect(agencySummary(list)).toEqual({
      total: 5,
      atRisk: 1,
      uncontacted: 1,
      pickedUp: 1,
      toCollect: "115.99",
      returnDays: 7,
    });
    const msg = agencyMessage(list, { tienda: "Mi <Tienda>", webUrl: "https://s.test" });
    expect(msg).toContain("Pedidos en agencia");
    expect(msg).toContain("Mi &lt;Tienda&gt;");
    expect(msg).toContain("🔴 <b>6 d</b> · Luis Barrera");
    expect(msg).toContain("No contesta");
    expect(msg).toContain("https://s.test/panel/pedidos?vista=agencia");
  });
});

describe.skipIf(!hasDb)("pedidos en agencia: vista y gestión", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });

  beforeAll(async () => {
    app = await testApp();
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
    await pg.end();
  });

  it("lista por días en agencia, anota la gestión y la borra", async () => {
    const o = await h.owner("agencia");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const newOrder = async (nombre: string) => {
      const r = await h.call(o.cookie, "POST", "/api/orders", {
        customer: {
          nombre,
          apellido: "Pérez",
          telefono: "0991112233",
          ciudad: "QUITO",
          direccion: "Av. Amazonas 123",
        },
        items: [{ productId: product.json().id, quantity: 2 }],
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().order.id as string;
    };
    // Como si Dropi hubiera reportado la llegada a la agencia hace N días.
    const arrive = (id: string, daysAgo: number) =>
      withTenant(db, o.org.id, async (tx) => {
        await tx.update(schema.orders).set({ stage: "en_oficina" }).where(eq(schema.orders.id, id));
        await tx.insert(schema.orderEvents).values({
          orderId: id,
          source: "dropi",
          stage: "en_oficina",
          rawStatus: "PARA RETIRO EN AGENCIA SERVIENTREGA",
          createdAt: new Date(Date.now() - daysAgo * DAY - 3600_000),
        });
      });
    const viejo = await newOrder("Luis");
    const nuevo = await newOrder("Ana");
    const otro = await newOrder("Sin llegar"); // sigue por subir: no aparece
    await arrive(viejo, 5);
    await arrive(nuevo, 1);

    const get = async () =>
      (await h.call(o.cookie, "GET", "/api/orders/agency")).json() as {
        summary: ReturnType<typeof agencySummary>;
        orders: AgencyOrder[];
      };
    let v = await get();
    expect(v.orders.map((x) => x.id)).toEqual([viejo, nuevo]);
    expect(v.orders.some((x) => x.id === otro)).toBe(false);
    expect(v.orders[0]).toMatchObject({
      name: "Luis Pérez",
      days: 5,
      left: 2,
      status: "sin_contactar",
      product: "Mega Red x2",
    });
    expect(v.summary).toMatchObject({ total: 2, atRisk: 1, uncontacted: 2, toCollect: "76.00" });

    // Anotar que confirmó, con el día en que retira.
    const put = await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, {
      status: "confirmo",
      note: "pasa el sábado",
      promisedFor: "2026-12-12",
    });
    expect(put.statusCode, put.body).toBe(200);
    v = await get();
    expect(v.orders[0]).toMatchObject({
      status: "confirmo",
      note: "pasa el sábado",
      promisedFor: "2026-12-12",
    });
    expect(v.summary.uncontacted).toBe(1);
    // Queda en el historial del pedido.
    const detail = (await h.call(o.cookie, "GET", `/api/orders/${viejo}`)).json();
    expect(detail.events.map((e: { message: string }) => e.message).join("\n")).toContain(
      "Gestión de retiro: confirmó que retira (2026-12-12) — pasa el sábado.",
    );

    // Un estado que no existe se rechaza; borrar vuelve a «sin contactar».
    const bad = await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: "x" });
    expect(bad.statusCode).toBe(400);
    await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: null });
    expect((await get()).orders[0]?.status).toBe("sin_contactar");

    // Ya retiró: se marca, queda en el historial y el recordatorio diario se detiene.
    const row0 = async () => {
      const [r] = await withTenant(db, o.org.id, (tx) =>
        tx.select().from(schema.orders).where(eq(schema.orders.id, viejo)),
      );
      if (!r) throw new Error("sin pedido");
      return r;
    };
    expect(await pickupStopsReminder({ db }, o.org.id, await row0())).toBe(false);
    const ret = await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, {
      status: "retirado",
    });
    expect(ret.statusCode, ret.body).toBe(200);
    v = await get();
    expect(v.orders[0]).toMatchObject({ status: "retirado", photoMessageId: null });
    expect(v.summary).toMatchObject({ pickedUp: 1, atRisk: 0 });
    expect(await pickupStopsReminder({ db }, o.org.id, await row0())).toBe(true);
    const events = (await h.call(o.cookie, "GET", `/api/orders/${viejo}`)).json().events;
    expect(events.map((e: { message: string }) => e.message).join("\n")).toContain(
      "ya retiró, falta que Servientrega lo registre",
    );
    // Si fue un error, otra gestión reactiva el recordatorio.
    await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: "confirmo" });
    expect(await pickupStopsReminder({ db }, o.org.id, await row0())).toBe(false);
    // Una gestión de una estadía anterior en la agencia no detiene nada.
    await withTenant(db, o.org.id, (tx) =>
      tx
        .update(schema.orders)
        .set({ pickup: { status: "retirado", at: new Date(Date.now() - 30 * DAY).toISOString() } })
        .where(eq(schema.orders.id, viejo)),
    );
    expect(await pickupStopsReminder({ db }, o.org.id, await row0())).toBe(false);
    await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: null });

    // Sin avisos configurados el recordatorio no sale y lo dice.
    const remind = await h.call(o.cookie, "POST", `/api/orders/${viejo}/pickup/remind`, {});
    expect(remind.statusCode).toBe(409);
    expect(remind.json().error).toBe("no_enviado");

    // Otra tienda no ve estos pedidos ni puede anotarlos.
    const other = await h.owner("ajena");
    expect((await h.call(other.cookie, "GET", "/api/orders/agency")).json().orders).toEqual([]);
    const foreign = await h.call(other.cookie, "PUT", `/api/orders/${viejo}/pickup`, {
      status: "no_quiere",
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe("inicio: rango de fechas", () => {
  it("valida, ordena y limita el rango", async () => {
    const { parseRange } = await import("./routes/dashboard.js");
    const today = "2026-12-10";
    expect(parseRange({}, today)).toEqual({ from: today, to: today });
    expect(parseRange({ desde: "x", hasta: "2026-13-45" }, today)).toEqual({
      from: today,
      to: today,
    });
    expect(parseRange({ desde: "2026-12-05", hasta: "2026-12-01" }, today)).toEqual({
      from: "2026-12-01",
      to: "2026-12-05",
    });
    expect(parseRange({ desde: "2020-01-01", hasta: "2026-12-10" }, today).from).toBe("2025-11-06");
  });
});
