import { createDb, schema, withTenant } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agencyOfMove, parseTracking } from "./carriers/servientrega-tracking.js";
import { checkNovelties, readCourier } from "./orders/courier.js";
import {
  agencyKey,
  checkTransfers,
  extrasDiffer,
  packageKey,
  pickupHolds,
} from "./orders/reassign.js";
import { client, hasDb, testApp } from "./test-helpers.js";
import { sign } from "./whatsapp/signature.js";

const DAY = 86400_000;
const DROPI_TOKEN = "tok-paquete-parado";
const TENA = "TENA_PRINCIPAL---CENTRO---AV 15 DE NOVIEMBRE";
const APP_SECRET = "abcdefabcdefabcdefabcdefabcdef34";
const WA_TOKEN = "EAAG-token-de-prueba-paquete-1234";

type Item = Parameters<typeof packageKey>[0][number];
const item = (over: Partial<Item>): Item => ({
  productId: "p1",
  name: "Mega Red",
  quantity: 2,
  unitPrice: "19.00",
  dropiProductId: "777",
  dropiVariationId: null,
  ...over,
});

describe("paquete parado: reglas", () => {
  it("compara la agencia por su nombre y el paquete por producto, variante y cantidad", () => {
    expect(agencyKey(TENA)).toBe("TENA_PRINCIPAL");
    expect(agencyKey(" tena_principal ---otro sector")).toBe("TENA_PRINCIPAL");
    expect(agencyKey(null)).toBe("");
    // El precio no cuenta: es el mismo paquete aunque se venda a otro valor.
    expect(packageKey([item({ unitPrice: "15.00" })])).toBe(packageKey([item({})]));
    expect(packageKey([item({ quantity: 1 })])).not.toBe(packageKey([item({})]));
    expect(packageKey([item({ dropiVariationId: "9" })])).not.toBe(packageKey([item({})]));
    expect(packageKey([item({ dropiProductId: "888" })])).not.toBe(packageKey([item({})]));
    // El orden de las líneas no importa.
    const a = item({});
    const b = item({ dropiProductId: "888", name: "Colágeno", quantity: 1 });
    expect(packageKey([a, b])).toBe(packageKey([b, a]));
    // Otro regalo de la oferta (adicional de Dropi): sirve igual, pero se avisa.
    const gift = (id: string) => [
      item({
        dropiExtras: [{ dropiProductId: id, dropiVariationId: null, quantity: 1, price: "0.10" }],
      }),
    ];
    expect(packageKey(gift("61592"), false)).toBe(packageKey(gift("111484"), false));
    expect(packageKey(gift("61592"), false)).toBe(packageKey([item({})], false));
    expect(extrasDiffer(gift("61592"), gift("111484"))).toBe(true);
    expect(extrasDiffer(gift("61592"), gift("61592"))).toBe(false);
  });
});

/** Página de rastreo de Servientrega con estos movimientos (hora de Ecuador). */
const ecTime = (d: Date) =>
  new Date(d.getTime() - 5 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
const trackingHtml = (moves: { at: Date; text: string; status?: string }[]) =>
  `<html><div class="timeline" id="timeline">${moves
    .map(
      (m) =>
        `<div class="timeline-item"><div class="timeline-content"><h6>${m.status ?? "EN PROCESAMIENTO"}</h6><p>${ecTime(m.at)}</p><p>${m.text}</p></div></div>`,
    )
    .join("")}</div></html>`;

describe("rastreo de Servientrega", () => {
  it("lee los movimientos con su hora de Ecuador y la agencia a la que entra", () => {
    const html = `<div class="timeline-content">
        <h6>EN PROCESAMIENTO</h6>
        <p>2026-12-24 19:59</p>
        <p>En Ruta a Centro Logistico CL MACHALA</p>
      </div><div class="timeline-content">
        <h6>EN PROCESAMIENTO</h6>
        <p>2026-12-26 11:00</p>
        <p>Ingresando en Agencia MACHALA_LAS PALMERAS</p>
      </div>`;
    const moves = parseTracking(html);
    expect(moves).toHaveLength(2);
    expect(moves[0]?.text).toBe("Ingresando en Agencia MACHALA_LAS PALMERAS");
    expect(moves[0]?.at.toISOString()).toBe("2026-12-26T16:00:00.000Z");
    expect(agencyOfMove(moves[0]?.text ?? "")).toBe("MACHALA_LAS PALMERAS");
    expect(agencyOfMove("Ingresando Operativo a Centro Logistico CL MACHALA")).toBeNull();
    expect(parseTracking("<html>Guía no encontrada</html>")).toEqual([]);
  });

  it("novedad: el motivo es el movimiento «DEVUELTO»; si después entra a una agencia, está ahí", () => {
    const at = (s: string) => new Date(`${s}:00-05:00`);
    const moves = [
      { status: "EN PROCESAMIENTO", at: at("2026-12-28T10:52"), text: "Novedad en CS" },
      {
        status: "EN PROCESAMIENTO",
        at: at("2026-12-23T17:02"),
        text: "Ingresando en Agencia DURAN_5 DE JUNIO",
      },
      {
        status: "DEVUELTO",
        at: at("2026-12-23T07:42"),
        text: "Demorado por Condiciones Climatologicas Adversas",
      },
      { status: "EN PROCESAMIENTO", at: at("2026-12-22T22:55"), text: "En Ruta a CL GUAYAQUIL" },
    ];
    const r = readCourier(moves);
    expect(r.novedad?.text).toBe("Demorado por Condiciones Climatologicas Adversas");
    expect(r.agency).toMatchObject({ name: "DURAN_5 DE JUNIO" });
    expect(r.review?.text).toBe("Novedad en CS");
    // Sin entrar a una agencia después del motivo: no está en agencia.
    expect(readCourier(moves.slice(2)).agency).toBeNull();
  });
});

describe.skipIf(!hasDb)("paquete parado: reasignar a un pedido nuevo", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const dropiOrders: unknown[] = [];

  // Dropi falso (API por token): provincias, ciudades y crear la orden.
  const dropiFetch = (async (url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    if (headers["dropi-integration-key"] !== DROPI_TOKEN)
      return Response.json({ isSuccess: false, message: "Access denied" }, { status: 401 });
    const path = url.replace("https://api.dropi.ec/integrations/", "");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "department")
      return Response.json({ isSuccess: true, objects: [{ id: 5, name: "NAPO" }] });
    if (path === "trajectory/bycity")
      return Response.json({
        isSuccess: true,
        objects: body.department_id === 5 ? [{ id: 50, city: { id: 50, name: "TENA" } }] : [],
      });
    if (path === "orders/myorders" && init?.method === "POST") {
      dropiOrders.push(body);
      return Response.json({
        isSuccess: true,
        objects: { id: 900 + dropiOrders.length, status: "PENDIENTE CONFIRMACION" },
      });
    }
    if (path.startsWith("orders/myorders?")) return Response.json({ isSuccess: true, objects: [] });
    return Response.json({ message: "no simulado" }, { status: 404 });
  }) as unknown as typeof fetch;

  // Rastreo de Servientrega falso.
  const tracking = { html: "" };
  const trackingFetch = (async () => new Response(tracking.html)) as unknown as typeof fetch;

  // WhatsApp falso: guarda los mensajes enviados.
  const waSent: { to: string; text: string }[] = [];
  const metaFetch = (async (url: string, init?: RequestInit) => {
    if (url.includes("fields=display_phone_number"))
      return Response.json({ id: "P", display_phone_number: "+1 555", verified_name: "Test" });
    if (url.endsWith("/messages")) {
      const b = JSON.parse(String(init?.body ?? "{}"));
      waSent.push({ to: b.to, text: b.text?.body ?? JSON.stringify(b) });
      return Response.json({ messages: [{ id: `wamid.X${Date.now()}${Math.random()}` }] });
    }
    return Response.json({ success: true });
  }) as unknown as typeof fetch;

  beforeAll(async () => {
    app = await testApp(
      { AGENT_DEBOUNCE_MS: "0" },
      {
        dropiFetch,
        metaFetch,
      },
    );
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
    await pg.end();
  });

  async function store(name: string) {
    const o = await h.owner(name);
    const saved = await h.call(o.cookie, "PUT", "/api/integrations/dropi", {
      token: DROPI_TOKEN,
      country: "EC",
      options: { duplicateDays: 0, quoteBeforeUpload: false, checkStock: false },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
      dropiProductId: "777",
    });
    expect(product.statusCode, product.body).toBe(201);
    const productId = product.json().id as string;
    const newOrder = async (
      nombre: string,
      telefono: string,
      over: { upload?: boolean; agencia?: string; provincia?: string } = {},
    ) => {
      const r = await h.call(o.cookie, "POST", "/api/orders", {
        customer: {
          nombre,
          apellido: "Pérez",
          telefono,
          ciudad: "TENA",
          provincia: over.provincia ?? "NAPO",
          direccion: "Retiro en agencia",
          agencia: over.agencia ?? TENA,
        },
        items: [{ productId, quantity: 2 }],
        upload: over.upload ?? false,
      });
      expect(r.statusCode, r.body).toBe(201);
      return r.json();
    };
    // Como si Dropi lo hubiera subido y reportado en la agencia hace N días.
    const arrive = (id: string, daysAgo: number, dropiOrderId: string) =>
      withTenant(db, o.org.id, async (tx) => {
        await tx
          .update(schema.orders)
          .set({
            stage: "en_oficina",
            dropiOrderId,
            dropiStatus: "PARA RETIRO EN AGENCIA SERVIENTREGA",
            trackingCode: `G${dropiOrderId}`,
            carrier: "SERVIENTREGA",
            supplierCost: "12.00",
            shippingCost: "4.50",
            uploadedAt: new Date(Date.now() - (daysAgo + 3) * DAY),
          })
          .where(eq(schema.orders.id, id));
        await tx.insert(schema.orderEvents).values({
          orderId: id,
          source: "dropi",
          stage: "en_oficina",
          rawStatus: "PARA RETIRO EN AGENCIA SERVIENTREGA",
          createdAt: new Date(Date.now() - daysAgo * DAY - 3600_000),
        });
      });
    const row = async (id: string) => {
      const [r] = await withTenant(db, o.org.id, (tx) =>
        tx.select().from(schema.orders).where(eq(schema.orders.id, id)),
      );
      if (!r) throw new Error("sin pedido");
      return r;
    };
    return { o, newOrder, arrive, row };
  }

  it("mismo producto con otro regalo: se ofrece, se avisa y el pedido queda con el del paquete", async () => {
    const { o, newOrder, arrive, row } = await store("parado-regalo");
    const gift = (id: string, price: string) => ({
      dropiExtras: [{ dropiProductId: id, dropiVariationId: null, quantity: 1, price }],
    });
    const setGift = (id: string, extra: ReturnType<typeof gift>) =>
      withTenant(db, o.org.id, async (tx) => {
        const [r] = await tx.select().from(schema.orders).where(eq(schema.orders.id, id));
        if (!r) throw new Error("sin pedido");
        await tx
          .update(schema.orders)
          .set({ items: r.items.map((i) => ({ ...i, ...extra })) })
          .where(eq(schema.orders.id, id));
      });
    // Armando (regalo 61592) no retira; el pedido nuevo tiene otro regalo (111484).
    const armando = (await newOrder("Armando", "0991140001")).order.id as string;
    await setGift(armando, gift("61592", "0.10"));
    await arrive(armando, 5, "8503091");
    const nuevo = (await newOrder("Rosa", "0991140002")).order.id as string;
    await setGift(nuevo, gift("111484", "8.00"));

    const parked = (await h.call(o.cookie, "GET", `/api/orders/${nuevo}/parked`)).json();
    expect(parked.packages).toMatchObject([{ orderId: armando, extrasDiffer: true }]);
    const board = (await h.call(o.cookie, "GET", "/api/orders/parked-packages")).json();
    expect(board.byOrder[nuevo]).toMatchObject([{ orderId: armando, extrasDiffer: true }]);
    const view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(view.orders.find((x: { id: string }) => x.id === armando).waiting).toMatchObject([
      { orderId: nuevo, extrasDiffer: true },
    ]);

    const r = await h.call(o.cookie, "POST", `/api/orders/${nuevo}/reassign`, {
      fromOrderId: armando,
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ extrasDiffer: true, trackingCode: "G8503091" });
    // Lo que retira es lo del paquete: el pedido queda con el regalo de Armando.
    const after = await row(nuevo);
    expect(after.items[0]?.dropiExtras?.[0]?.dropiProductId).toBe("61592");
    expect(after.dropiOrderId).toBe("8503091");
  });

  it("el pedido nuevo usa el paquete, hereda la guía y la llegada, y el parado se cancela", async () => {
    const { o, newOrder, arrive, row } = await store("parado");
    const luis = (await newOrder("Luis", "0991110001")).order.id as string;
    const reciente = (await newOrder("Rosa", "0991110002")).order.id as string;
    await arrive(luis, 5, "4001");
    await arrive(reciente, 1, "4002"); // 1 día: todavía no se ofrece

    // Pedido nuevo para la misma agencia con el mismo producto: no se sube, queda en «Revisar».
    const nuevo = await newOrder("Ana", "0991110003", { upload: true });
    const ana = nuevo.order.id as string;
    expect(nuevo.result).toMatchObject({ status: "revision" });
    expect(nuevo.result.reason).toContain("hace 5 días");
    expect(nuevo.result.reason).toContain("guía G4001");
    expect(dropiOrders).toHaveLength(0);

    const parked = (await h.call(o.cookie, "GET", `/api/orders/${ana}/parked`)).json();
    expect(parked.packages.map((p: { orderId: string }) => p.orderId)).toEqual([luis]);
    expect(parked.packages[0]).toMatchObject({ name: "Luis Pérez", days: 5, total: "38.00" });

    // En la vista «En agencia» el paquete de Luis muestra a quién le sirve.
    let view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    const luisRow = view.orders.find((x: { id: string }) => x.id === luis);
    expect(luisRow.waiting.map((w: { orderId: string }) => w.orderId)).toEqual([ana]);
    expect(view.orders.find((x: { id: string }) => x.id === reciente).waiting).toEqual([]);

    // Otra agencia de otra provincia: no se ofrece.
    const otra = (
      await newOrder("Pedro", "0991110004", {
        agencia: "PUYO_CENTRO---CENTRO---AV X",
        provincia: "PASTAZA",
      })
    ).order.id as string;
    expect((await h.call(o.cookie, "GET", `/api/orders/${otra}/parked`)).json().packages).toEqual(
      [],
    );

    // Columna «Por subir»: Ana aparece con el paquete de Luis; Pedro (otra provincia), no.
    const board = (await h.call(o.cookie, "GET", "/api/orders/parked-packages")).json();
    expect(Object.keys(board.byOrder)).toEqual([ana]);
    expect(board.byOrder[ana]).toMatchObject([{ orderId: luis, name: "Luis Pérez", days: 5 }]);

    // Un paquete que no le sirve (muy reciente) no se puede reasignar.
    const bad = await h.call(o.cookie, "POST", `/api/orders/${ana}/reassign`, {
      fromOrderId: reciente,
    });
    expect(bad.statusCode).toBe(409);

    // Ana compró a otro valor: la agencia cobra el de la guía y queda anotado.
    await withTenant(db, o.org.id, (tx) =>
      tx.update(schema.orders).set({ total: "35.00" }).where(eq(schema.orders.id, ana)),
    );
    const r = await h.call(o.cookie, "POST", `/api/orders/${ana}/reassign`, { fromOrderId: luis });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({
      ok: true,
      trackingCode: "G4001",
      total: "38.00",
      previousTotal: "35.00",
      priceChanged: true,
      // Sin WhatsApp ni aviso configurado no sale (en la tienda real sí).
      notified: false,
    });

    const a = await row(ana);
    expect(a).toMatchObject({
      stage: "en_oficina",
      dropiOrderId: "4001",
      trackingCode: "G4001",
      total: "38.00",
      supplierCost: "12.00",
      shippingCost: "4.50",
    });
    expect(a.customer.nombre).toBe("Ana");
    expect(await row(luis)).toMatchObject({
      stage: "cancelado",
      dropiOrderId: null,
      trackingCode: "G4001",
    });

    // En la vista sale Ana con los días del paquete (el plazo de devolución no se reinicia).
    view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(view.orders.some((x: { id: string }) => x.id === luis)).toBe(false);
    expect(view.orders.find((x: { id: string }) => x.id === ana)).toMatchObject({
      name: "Ana Pérez",
      days: 5,
      left: 2,
      trackingCode: "G4001",
      status: "sin_contactar",
    });

    // Historial de los dos pedidos.
    const evA = (await h.call(o.cookie, "GET", `/api/orders/${ana}`)).json().events;
    expect(evA.map((e: { message: string }) => e.message).join("\n")).toContain(
      "La agencia cobra $38.00 (valor de la guía); el pedido era de $35.00.",
    );
    const evL = (await h.call(o.cookie, "GET", `/api/orders/${luis}`)).json().events;
    expect(evL.map((e: { message: string }) => e.message).join("\n")).toContain(
      "al pedido de Ana Pérez",
    );

    // Dropi sigue la orden 4001: sus estados ahora los recibe el pedido de Ana.
    const [route] = await db
      .select({ secret: schema.dropiRoutes.secret })
      .from(schema.dropiRoutes)
      .where(eq(schema.dropiRoutes.tenantId, o.org.id));
    expect(route).toBeTruthy();
    const wh = await app.inject({
      method: "POST",
      url: `/api/webhooks/dropi/${route?.secret}`,
      payload: { id: 4001, status: "ENTREGADO" },
    });
    expect(wh.statusCode, wh.body).toBe(200);
    expect((await row(ana)).stage).toBe("entregado");
    expect((await row(luis)).stage).toBe("cancelado");

    // El paquete ya no está disponible para nadie más.
    const again = await h.call(o.cookie, "POST", `/api/orders/${otra}/reassign`, {
      fromOrderId: luis,
    });
    expect(again.statusCode).toBe(409);

    // El paquete que recibió Ana tampoco se le ofrece a otro pedido nuevo enseguida: ella
    // tiene sus días para retirarlo (aunque el paquete ya lleve 5 en la agencia).
    const [anaArrival] = await withTenant(db, o.org.id, (tx) =>
      tx
        .update(schema.orders)
        .set({ stage: "en_oficina" })
        .where(eq(schema.orders.id, ana))
        .returning({ id: schema.orders.id }),
    );
    expect(anaArrival).toBeTruthy();
    const otro = (await newOrder("Mario", "0991110005")).order.id as string;
    expect((await h.call(o.cookie, "GET", `/api/orders/${otro}/parked`)).json().packages).toEqual(
      [],
    );
    view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(view.orders.find((x: { id: string }) => x.id === ana)?.waiting ?? []).toEqual([]);
  });

  it("otra agencia de la misma provincia: se usa con traslado y llega cuando el asesor lo marca", async () => {
    const { o, newOrder, arrive, row } = await store("parado-traslado");
    const NORTE = "TENA_NORTE---NORTE---AV X";
    const [route] = await db
      .select({ secret: schema.dropiRoutes.secret })
      .from(schema.dropiRoutes)
      .where(eq(schema.dropiRoutes.tenantId, o.org.id));
    const dropiSays = (id: number, status: string) =>
      app.inject({
        method: "POST",
        url: `/api/webhooks/dropi/${route?.secret}`,
        payload: { id, status },
      });

    const luis = (await newOrder("Luis", "0991120001")).order.id as string;
    await arrive(luis, 5, "5001");
    // Pedido nuevo para otra agencia de Napo: queda en «Revisar» ofreciendo el traslado.
    const nuevo = await newOrder("Ana", "0991120002", { upload: true, agencia: NORTE });
    const ana = nuevo.order.id as string;
    expect(nuevo.result).toMatchObject({ status: "revision" });
    expect(nuevo.result.reason).toContain("traslado");
    const parked = (await h.call(o.cookie, "GET", `/api/orders/${ana}/parked`)).json();
    expect(parked.packages).toMatchObject([{ orderId: luis, transfer: true }]);
    const view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(view.orders.find((x: { id: string }) => x.id === luis).waiting).toMatchObject([
      { orderId: ana, transfer: true },
    ]);

    const r = await h.call(o.cookie, "POST", `/api/orders/${ana}/reassign`, { fromOrderId: luis });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ transfer: true, trackingCode: "G5001", notified: false });
    let a = await row(ana);
    expect(a).toMatchObject({ stage: "en_transito", dropiOrderId: "5001", trackingCode: "G5001" });
    expect(a.customer.agencia).toBe(NORTE);
    expect(a.transfer).toMatchObject({ status: "solicitado", fromOrderId: luis, toAgency: NORTE });
    expect(await row(luis)).toMatchObject({ stage: "cancelado", dropiOrderId: null });

    // Traslado pendiente con el mensaje para Servientrega.
    const list = (await h.call(o.cookie, "GET", "/api/orders/transfers")).json().transfers;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ orderId: ana, name: "Ana Pérez", trackingCode: "G5001" });
    expect(list[0].message).toContain("guía G5001");
    expect(list[0].message).toContain("Ana Pérez");
    // No está en «En agencia» mientras viaja, aunque Dropi diga que está en oficina (la de origen).
    expect((await dropiSays(5001, "EN OFICINA")).statusCode).toBe(200);
    expect((await row(ana)).stage).toBe("en_transito");
    const during = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(during.orders.some((x: { id: string }) => x.id === ana)).toBe(false);

    // Llegó: pasa a «En agencia» con los días desde hoy.
    const ok = await h.call(o.cookie, "POST", `/api/orders/${ana}/transfer/llego`);
    expect(ok.statusCode, ok.body).toBe(200);
    a = await row(ana);
    expect(a.stage).toBe("en_oficina");
    expect(a.transfer?.status).toBe("llego");
    const after = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(after.orders.find((x: { id: string }) => x.id === ana)).toMatchObject({ days: 0 });
    expect((await h.call(o.cookie, "GET", "/api/orders/transfers")).json().transfers).toEqual([]);
    expect((await h.call(o.cookie, "POST", `/api/orders/${ana}/transfer/llego`)).statusCode).toBe(
      409,
    );

    // Otro traslado que Servientrega no hace: se deshace y cada pedido vuelve a lo suyo.
    const mario = (await newOrder("Mario", "0991120003")).order.id as string;
    await arrive(mario, 6, "5002");
    const rosa = (await newOrder("Rosa", "0991120004", { agencia: NORTE })).order.id as string;
    expect(
      (await h.call(o.cookie, "POST", `/api/orders/${rosa}/reassign`, { fromOrderId: mario }))
        .statusCode,
    ).toBe(200);
    const undo = await h.call(o.cookie, "POST", `/api/orders/${rosa}/transfer/cancelar`);
    expect(undo.statusCode, undo.body).toBe(200);
    expect(await row(rosa)).toMatchObject({
      stage: "revision",
      dropiOrderId: null,
      trackingCode: null,
      transfer: null,
    });
    expect(await row(mario)).toMatchObject({ stage: "en_oficina", dropiOrderId: "5002" });
    expect((await dropiSays(5002, "ENTREGADO")).statusCode).toBe(200);
    expect((await row(mario)).stage).toBe("entregado");
    expect((await row(rosa)).stage).toBe("revision");
  });

  it("el traslado se da por llegado solo cuando el rastreo muestra la agencia de destino", async () => {
    const { o, newOrder, arrive, row } = await store("traslado-rastreo");
    const NORTE = "TENA_NORTE---NORTE---AV X";
    const luis = (await newOrder("Luis", "0991130001")).order.id as string;
    await arrive(luis, 5, "6001");
    const ana = (await newOrder("Ana", "0991130002", { agencia: NORTE })).order.id as string;
    const r = await h.call(o.cookie, "POST", `/api/orders/${ana}/reassign`, { fromOrderId: luis });
    expect(r.statusCode, r.body).toBe(200);
    const hour = 3600_000;

    // Todavía en la agencia de origen: no llega, pero queda el último movimiento.
    tracking.html = trackingHtml([
      { at: new Date(Date.now() - 5 * 86400_000), text: "Ingresando en Agencia TENA_PRINCIPAL" },
    ]);
    await checkTransfers({ db, fetchImpl: trackingFetch, tenantIds: [o.org.id] });
    let a = await row(ana);
    expect(a.stage).toBe("en_transito");
    expect(a.transfer?.lastMove?.text).toBe("Ingresando en Agencia TENA_PRINCIPAL");
    expect(a.transfer?.checkedAt).toBeTruthy();
    const list = (await h.call(o.cookie, "GET", "/api/orders/transfers")).json().transfers;
    expect(list[0].lastMove.text).toBe("Ingresando en Agencia TENA_PRINCIPAL");

    // Entra a la agencia nueva, pero no se vuelve a consultar antes de 2 horas.
    const at = new Date(Date.now() + hour);
    tracking.html = trackingHtml([
      { at, text: "Ingresando en Agencia TENA_NORTE" },
      { at: new Date(Date.now() - 5 * 86400_000), text: "Ingresando en Agencia TENA_PRINCIPAL" },
    ]);
    await checkTransfers({ db, fetchImpl: trackingFetch, tenantIds: [o.org.id] });
    expect((await row(ana)).stage).toBe("en_transito");

    // Pasadas las 2 horas: llega, con la hora del rastreo como llegada.
    await withTenant(db, o.org.id, async (tx) => {
      const cur = await row(ana);
      await tx
        .update(schema.orders)
        .set({
          transfer: cur.transfer
            ? { ...cur.transfer, checkedAt: new Date(Date.now() - 3 * hour).toISOString() }
            : null,
        })
        .where(eq(schema.orders.id, ana));
    });
    await checkTransfers({ db, fetchImpl: trackingFetch, tenantIds: [o.org.id] });
    a = await row(ana);
    expect(a.stage).toBe("en_oficina");
    expect(a.transfer?.status).toBe("llego");
    expect(a.transfer?.arrivedAt).toBe(
      new Date(Math.floor(at.getTime() / 60_000) * 60_000).toISOString(),
    );
    const ev = (await h.call(o.cookie, "GET", `/api/orders/${ana}`)).json().events;
    expect(ev.map((e: { message: string }) => e.message).join("\n")).toContain(
      "El rastreo de Servientrega muestra que el paquete ya está en",
    );
    expect((await h.call(o.cookie, "GET", "/api/orders/transfers")).json().transfers).toEqual([]);
  });

  it("novedad de Servientrega: guarda el motivo y, si el paquete ya está en la agencia, pasa a «En agencia»", async () => {
    const { o, newOrder, arrive, row } = await store("novedad-rastreo");
    const [route] = await db
      .select({ secret: schema.dropiRoutes.secret })
      .from(schema.dropiRoutes)
      .where(eq(schema.dropiRoutes.tenantId, o.org.id));
    const hour = 3600_000;
    const now = Date.now();
    const toNovedad = (id: string) =>
      withTenant(db, o.org.id, (tx) =>
        tx
          .update(schema.orders)
          .set({ stage: "novedad", dropiStatus: "NOVEDAD" })
          .where(eq(schema.orders.id, id)),
      );
    const check = () =>
      checkNovelties({ db, fetchImpl: trackingFetch, tenantIds: [o.org.id], now: new Date() });
    const motivo = {
      status: "DEVUELTO",
      at: new Date(now - 30 * hour),
      text: "Demorado por Condiciones Climatologicas Adversas",
    };

    // Retiro en agencia: después del motivo entró a la agencia.
    const ana = (await newOrder("Ana", "0991140001")).order.id as string;
    await arrive(ana, 0, "7001");
    await toNovedad(ana);
    tracking.html = trackingHtml([
      { at: new Date(now - 2 * hour), text: "Novedad en CS" },
      { at: new Date(now - 20 * hour), text: "Ingresando en Agencia TENA_PRINCIPAL" },
      motivo,
    ]);
    expect((await check()).moved).toBe(1);
    const a = await row(ana);
    expect(a.stage).toBe("en_oficina");
    expect(a.courier?.novedad?.text).toBe("Demorado por condiciones climatologicas adversas");
    expect(a.courier?.review?.text).toBe("Novedad en CS");
    expect(a.courier?.agency?.name).toBe("TENA_PRINCIPAL");
    const msgs = (await h.call(o.cookie, "GET", `/api/orders/${ana}`))
      .json()
      .events.map((e: { message: string }) => e.message)
      .join("\n");
    expect(msgs).toContain("Motivo de la novedad según el rastreo de Servientrega");
    expect(msgs).toContain("«Novedad en CS» sin detalle");
    // Sale en «En agencia» con los días desde la llegada que muestra el rastreo.
    const view = (await h.call(o.cookie, "GET", "/api/orders/agency")).json();
    expect(view.orders.some((x: { id: string }) => x.id === ana)).toBe(true);
    // Dropi vuelve a reportar la novedad: sigue en agencia.
    const wh = await app.inject({
      method: "POST",
      url: `/api/webhooks/dropi/${route?.secret}`,
      payload: { id: 7001, status: "NOVEDAD EN AGENCIA" },
    });
    expect(wh.statusCode, wh.body).toBe(200);
    expect((await row(ana)).stage).toBe("en_oficina");

    // Sin entrar a una agencia después del motivo: sigue en novedad, con el motivo guardado.
    const luis = (await newOrder("Luis", "0991140002")).order.id as string;
    await arrive(luis, 0, "7002");
    await toNovedad(luis);
    tracking.html = trackingHtml([motivo]);
    expect((await check()).moved).toBe(0);
    const l = await row(luis);
    expect(l.stage).toBe("novedad");
    expect(l.courier?.novedad?.text).toBe("Demorado por condiciones climatologicas adversas");
    // El aviso usa el motivo en {motivo}.
    const list = (await h.call(o.cookie, "GET", "/api/orders?stage=novedad")).json();
    expect(JSON.stringify(list)).toContain("Demorado por condiciones climatologicas adversas");
  });

  it("«confirmó que retira» aparta el paquete solo hasta el día prometido", () => {
    // 29 dic, 10:00 en Ecuador.
    const now = Date.parse("2026-12-29T15:00:00Z");
    const at = "2026-12-28T14:00:00Z";
    expect(pickupHolds({ status: "confirmo", promisedFor: "2026-12-28", at }, now)).toBe(false);
    expect(pickupHolds({ status: "confirmo", promisedFor: "2026-12-29", at }, now)).toBe(true);
    expect(pickupHolds({ status: "confirmo", promisedFor: "2026-12-30", at }, now)).toBe(true);
    // Sin día prometido: vale el día en que lo dijo.
    expect(pickupHolds({ status: "confirmo", at }, now)).toBe(false);
    expect(pickupHolds({ status: "confirmo", at: "2026-12-29T13:00:00Z" }, now)).toBe(true);
    expect(pickupHolds({ status: "retirado", at }, now)).toBe(true);
    expect(pickupHolds({ status: "no_contesta", at }, now)).toBe(false);
    expect(pickupHolds(null, now)).toBe(false);
  });

  it("«subir igual» salta la revisión y con 0 días no se revisa", async () => {
    const { o, newOrder, arrive } = await store("parado-off");
    const viejo = (await newOrder("Luis", "0991120001")).order.id as string;
    await arrive(viejo, 4, "5001");
    // Ya confirmó que retira: su paquete no se ofrece.
    await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: "confirmo" });
    expect((await newOrder("Rita", "0991120009", { upload: true })).result.status).toBe("subido");
    await h.call(o.cookie, "PUT", `/api/orders/${viejo}/pickup`, { status: null });

    const held = await newOrder("Ana", "0991120002", { upload: true });
    expect(held.result.status).toBe("revision");
    const forced = await h.call(o.cookie, "POST", `/api/orders/${held.order.id}/upload`, {
      force: true,
    });
    expect(forced.json().result.status, forced.body).toBe("subido");

    const opts = (await h.call(o.cookie, "GET", "/api/integrations/dropi")).json().options;
    expect(opts.reuseAgencyDays).toBe(3);
    const off = await h.call(o.cookie, "PUT", "/api/integrations/dropi", {
      country: "EC",
      options: { ...opts, reuseAgencyDays: 0 },
    });
    expect(off.statusCode, off.body).toBe(200);
    expect((await newOrder("Eva", "0991120003", { upload: true })).result.status).toBe("subido");
  });

  it("avisa al cliente nuevo y, si el asesor lo marca, al que no retiró", async () => {
    const { o, newOrder, arrive } = await store("parado-avisos");
    // Canal de WhatsApp y un mensaje de cada cliente (ventana de 24 h abierta).
    const pnid = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const ch = await h.call(o.cookie, "POST", "/api/channels", {
      name: "Principal",
      phoneNumberId: pnid,
      wabaId: "987654321",
      accessToken: WA_TOKEN,
      appSecret: APP_SECRET,
    });
    expect(ch.statusCode, ch.body).toBe(201);
    const inbound = async (from: string, text: string) => {
      const raw = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "WABA",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: pnid },
                  contacts: [{ wa_id: from, profile: { name: "Cliente" } }],
                  messages: [
                    {
                      from,
                      id: `wamid.${from}.${Date.now()}`,
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: "text",
                      text: { body: text },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const r = await app.inject({
        method: "POST",
        url: `/api/webhooks/whatsapp/${ch.json().id}`,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sign(raw, APP_SECRET),
        },
        payload: raw,
      });
      expect(r.statusCode).toBe(200);
    };
    await inbound("593991130001", "hola, ¿dónde retiro?");
    await inbound("593991130002", "quiero el Mega Red");

    // Avisos: «Llegó a la agencia» activo; «Paquete reasignado» apagado (la casilla viene
    // desmarcada, pero el asesor la marca).
    const opts = (await h.call(o.cookie, "GET", "/api/integrations/dropi")).json().options;
    await h.call(o.cookie, "PUT", "/api/integrations/dropi", {
      country: "EC",
      options: {
        ...opts,
        notices: {
          ...opts.notices,
          events: { ...opts.notices.events, retiro: { enabled: true, text: "", template: "" } },
        },
      },
    });

    const luis = (await newOrder("Luis", "0991130001")).order.id as string;
    await arrive(luis, 4, "6001");
    const ana = (await newOrder("Ana", "0991130002")).order.id as string;
    const parked = (await h.call(o.cookie, "GET", `/api/orders/${ana}/parked`)).json();
    expect(parked.notifyPreviousDefault).toBe(false);

    waSent.length = 0;
    const r = await h.call(o.cookie, "POST", `/api/orders/${ana}/reassign`, {
      fromOrderId: luis,
      notifyPrevious: true,
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ notified: true, previousNotified: true });

    const toAna = waSent.filter((m) => m.to === "593991130002").map((m) => m.text);
    const toLuis = waSent.filter((m) => m.to === "593991130001").map((m) => m.text);
    // Ana: la agencia con su ficha y la guía del paquete; a nombre de ella.
    expect(toAna).toHaveLength(1);
    expect(toAna[0]).toContain("ya llegó a");
    expect(toAna[0]).toContain("número de guía: G6001");
    // Luis: su pedido se canceló y el paquete ya no está; nada de la guía ni de la agencia.
    expect(toLuis).toHaveLength(1);
    expect(toLuis[0]).toContain("lo cancelamos y ya no está disponible en la agencia");
    expect(toLuis[0]).not.toContain("G6001");

    // Queda en el historial de Luis.
    const evL = (await h.call(o.cookie, "GET", `/api/orders/${luis}`)).json().events;
    expect(evL.map((e: { message: string }) => e.message).join("\n")).toContain(
      "Aviso «Paquete reasignado",
    );

    // Sin marcar la casilla no se le escribe al cliente anterior.
    const otro = (await newOrder("Rita", "0991130003")).order.id as string;
    await arrive(otro, 4, "6002");
    const eva = (await newOrder("Eva", "0991130004")).order.id as string;
    waSent.length = 0;
    const r2 = await h.call(o.cookie, "POST", `/api/orders/${eva}/reassign`, { fromOrderId: otro });
    expect(r2.json()).toMatchObject({ previousNotified: null });
    expect(waSent.some((m) => m.to === "593991130003")).toBe(false);
  });
});
