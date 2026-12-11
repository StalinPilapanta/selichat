import { createDb, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, hasDb, testApp } from "./test-helpers.js";

const DAY = 86400_000;

describe.skipIf(!hasDb)("pedidos: fechas, búsqueda y contador del menú", () => {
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

  it("tablero: en curso siempre, terminados solo de las fechas; búsqueda en todo", async () => {
    const o = await h.owner("filtros");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const newOrder = async (nombre: string, telefono: string) => {
      const r = await h.call(o.cookie, "POST", "/api/orders", {
        customer: { nombre, apellido: "Pérez", telefono, ciudad: "QUITO", direccion: "Av. 1" },
        items: [{ productId: product.json().id, quantity: 1 }],
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().order.id as string;
    };
    // Pedido creado hace N días que llegó a «stage» hace M días.
    const age = (id: string, createdDaysAgo: number, stage: string, stageDaysAgo: number) =>
      withTenant(db, o.org.id, async (tx) => {
        const at = (d: number) => new Date(Date.now() - d * DAY);
        await tx
          .update(schema.orders)
          .set({ stage, createdAt: at(createdDaysAgo), updatedAt: at(stageDaysAgo) })
          .where(eq(schema.orders.id, id));
        await tx
          .insert(schema.orderEvents)
          .values({ orderId: id, source: "dropi", stage, createdAt: at(stageDaysAgo) });
      });

    const viejoEnCamino = await newOrder("Viejo", "0991111111");
    const entregadoHoy = await newOrder("Reciente", "0992222222");
    const entregadoViejo = await newOrder("Antiguo", "0993333333");
    const porSubir = await newOrder("Nuevo", "0994444444");
    await age(viejoEnCamino, 90, "en_transito", 60);
    await age(entregadoHoy, 40, "entregado", 0);
    await age(entregadoViejo, 90, "entregado", 80);

    const { today } = (await h.call(o.cookie, "GET", "/api/today")).json();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const week = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * DAY).toISOString().slice(0, 10);
    const ids = async (qs: string) =>
      ((await h.call(o.cookie, "GET", `/api/orders?${qs}`)).json() as { id: string }[])
        .map((x) => x.id)
        .sort();

    // Tablero de los últimos 7 días: lo en curso (aunque sea viejo) + entregado esta semana.
    expect(await ids(`vista=tablero&desdeDia=${week}&hastaDia=${today}`)).toEqual(
      [viejoEnCamino, entregadoHoy, porSubir].sort(),
    );
    // Lista de los últimos 7 días: solo los creados en esos días.
    expect(await ids(`vista=lista&desdeDia=${week}&hastaDia=${today}`)).toEqual([porSubir]);
    // Búsqueda: en todo el historial, por nombre o teléfono.
    expect(await ids("q=antiguo")).toEqual([entregadoViejo]);
    // Sin tildes ni mayúsculas: «perez» encuentra «Pérez».
    expect((await ids("q=PEREZ")).length).toBe(4);
    expect(await ids("q=0993333")).toEqual([entregadoViejo]);
    expect(await ids(`q=${encodeURIComponent("+593 99 333")}`)).toEqual([entregadoViejo]);
    // Caracteres especiales no rompen la búsqueda.
    expect(await ids("q=%25_")).toEqual([]);

    // Contador del menú: el que falta subir.
    const nav = (await h.call(o.cookie, "GET", "/api/nav")).json();
    expect(nav.pending).toEqual({ count: 1, errors: 0 });
  });
});
