import { createDb, schema, withTenant } from "@chatea/db";
import { purchaseEvent, sha256 } from "@chatea/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";
import { reportTenant } from "./meta/conversions.js";
import { client, hasDb, testApp } from "./test-helpers.js";
import { sign } from "./whatsapp/signature.js";

const APP_SECRET = "abcdefabcdefabcdefabcdefabcdef12";
const TOKEN = "EAAG-token-de-prueba-123456789";

describe("evento de venta para Meta", () => {
  const base = {
    orderId: "o1",
    total: 29.999,
    currency: "USD",
    wabaId: "W1",
    pageId: "",
    eventTime: 1700000000,
  };
  it("usa el clic del anuncio cuando lo hay", () => {
    const e = purchaseEvent({ ...base, ctwaClid: "clid", phone: "593991234567" });
    expect(e).toMatchObject({
      event_name: "Purchase",
      event_id: "selichat-o1",
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      user_data: { whatsapp_business_account_id: "W1", ctwa_clid: "clid" },
      custom_data: { currency: "USD", value: 30 },
    });
    expect(e?.user_data).not.toHaveProperty("ph");
  });
  it("sin clic usa el teléfono cifrado y la página; sin página no se envía", () => {
    expect(purchaseEvent({ ...base, ctwaClid: null, phone: "+593 99 123 4567" })).toBeNull();
    const e = purchaseEvent({ ...base, ctwaClid: null, phone: "+593 99 123 4567", pageId: "55" });
    expect(e?.user_data).toEqual({
      whatsapp_business_account_id: "W1",
      page_id: "55",
      ph: [sha256("593991234567")],
    });
  });
});

/** Meta simulado: canal, píxel de WhatsApp y Conversions API. */
function fakeMeta() {
  const events: Record<string, unknown>[] = [];
  let datasetExists = false;
  let failEvents: {
    code: number;
    message: string;
    error_subcode?: number;
    error_user_title?: string;
    error_user_msg?: string;
    fbtrace_id?: string;
  } | null = null;
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (url.includes("fields=display_phone_number"))
      return Response.json({ id: "PNID", display_phone_number: "+593 99 000 1111" });
    if (url.endsWith("/dataset") && init?.method === "POST") {
      datasetExists = true;
      return Response.json({ id: "DS-1" });
    }
    if (url.endsWith("/dataset"))
      return Response.json(datasetExists ? { data: [{ id: "DS-1" }] } : { data: [] });
    if (url.endsWith("/DS-1/events")) {
      if (failEvents) return Response.json({ error: failEvents }, { status: 403 });
      events.push(body);
      return Response.json({ events_received: 1 });
    }
    return Response.json({ success: true });
  }) as unknown as typeof fetch;
  return { f, events, fail: (e: typeof failEvents) => (failEvents = e) };
}

describe.skipIf(!hasDb)("Ventas reportadas a Meta (por tienda)", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const meta = fakeMeta();
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const env = loadEnv({ ...process.env, NODE_ENV: "test" });
  const wa = {
    encryptionKey: env.ENCRYPTION_KEY,
    graphVersion: env.WHATSAPP_GRAPH_VERSION,
    fetchImpl: meta.f,
  };
  let owner: Awaited<ReturnType<ReturnType<typeof client>["owner"]>>;
  let channelId = "";
  let orderId = "";

  beforeAll(async () => {
    app = await testApp({}, { metaFetch: meta.f });
    h = client(app);
    owner = await h.owner("meta");
    const pnid = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const ch = await h.call(owner.cookie, "POST", "/api/channels", {
      name: "Ventas",
      phoneNumberId: pnid,
      wabaId: "123456789",
      accessToken: TOKEN,
      appSecret: APP_SECRET,
    });
    expect(ch.statusCode, ch.body).toBe(201);
    channelId = ch.json().id;
    // Llega un cliente desde un anuncio de clic a WhatsApp.
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "123456789",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: pnid },
                contacts: [{ wa_id: "593991112222", profile: { name: "Ana" } }],
                messages: [
                  {
                    from: "593991112222",
                    id: `wamid.${pnid}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: "Hola, quiero el colágeno" },
                    referral: { source_type: "ad", source_id: "AD1", ctwa_clid: "clid-prueba" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const wh = await app.inject({
      method: "POST",
      url: `/api/webhooks/whatsapp/${channelId}`,
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw, APP_SECRET) },
      payload: raw,
    });
    expect(wh.statusCode, wh.body).toBe(200);
  });
  afterAll(async () => {
    await app.close();
    await pg.end();
  });

  const tenant = () => owner.org.id;
  const settings = (body: object) =>
    h.call(owner.cookie, "PUT", "/api/meta-conversions", {
      enabled: true,
      mode: "prueba",
      testCode: "TEST123",
      trigger: "entregado",
      ...body,
    });
  const setStage = (stage: string) =>
    withTenant(db, tenant(), (tx) =>
      tx.update(schema.orders).set({ stage }).where(eq(schema.orders.id, orderId)),
    );
  const clearMetaEvents = () =>
    withTenant(db, tenant(), (tx) =>
      tx.delete(schema.orderEvents).where(eq(schema.orderEvents.orderId, orderId)),
    );

  it("empieza apagado y no deja activar sin píxel", async () => {
    const r = (await h.call(owner.cookie, "GET", "/api/meta-conversions")).json();
    expect(r.config.enabled).toBe(false);
    expect(r.numbers).toEqual([expect.objectContaining({ id: channelId, datasetId: null })]);
    const res = await settings({});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("sin_pixel");
  });

  it("crea el píxel del número y valida el modo real", async () => {
    const url = `/api/meta-conversions/numbers/${channelId}/pixel`;
    const px = await h.call(owner.cookie, "POST", url);
    expect(px.statusCode, px.body).toBe(200);
    expect(px.json()).toEqual({ datasetId: "DS-1", existed: false });
    // Si Meta ya lo tenía (otra herramienta), se avisa.
    expect((await h.call(owner.cookie, "POST", url)).json().existed).toBe(true);

    expect((await settings({ testCode: "" })).json().error).toBe("sin_codigo_prueba");
    expect((await settings({ mode: "real" })).json().error).toBe("sin_confirmar");
    const ok = await settings({});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().config.activatedAt).toBeTruthy();
  });

  it("reporta la venta una sola vez por modo, al llegar a la etapa elegida", async () => {
    const [conv] = await withTenant(db, tenant(), (tx) =>
      tx.select().from(schema.conversations).limit(1),
    );
    const [order] = await withTenant(db, tenant(), (tx) =>
      tx
        .insert(schema.orders)
        .values({
          contactId: conv.contactId,
          conversationId: conv.id,
          stage: "confirmado",
          customer: {
            nombre: "Ana",
            apellido: "Pérez",
            telefono: "0991112222",
            provincia: "PICHINCHA",
            ciudad: "QUITO",
            direccion: "Av. Siempre Viva",
          },
          total: "30.00",
          currency: "USD",
        })
        .returning(),
    );
    orderId = order.id;

    // Confirmado todavía no cuenta (la tienda eligió «entregado»).
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 0, failed: 0 });

    await setStage("entregado");
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 1, failed: 0 });
    expect(meta.events.at(-1)).toMatchObject({
      partner_agent: "selichat",
      test_event_code: "TEST123",
      data: [
        {
          event_name: "Purchase",
          event_id: `selichat-${orderId}`,
          user_data: { whatsapp_business_account_id: "123456789", ctwa_clid: "clid-prueba" },
          custom_data: { currency: "USD", value: 30 },
        },
      ],
    });
    // No se repite.
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 0, failed: 0 });

    // Al pasar a real se reporta de verdad (lo de prueba no contaba), sin código de prueba.
    expect((await settings({ mode: "real", confirmedNoDuplicates: true })).statusCode).toBe(200);
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 1, failed: 0 });
    expect(meta.events.at(-1)).not.toHaveProperty("test_event_code");
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 0, failed: 0 });

    const r = (await h.call(owner.cookie, "GET", "/api/meta-conversions")).json();
    expect(r.totals).toEqual({ sent: 1, tests: 1, errors: 0 });
    expect(r.recent[0]).toMatchObject({ orderId, ok: true, mode: "real", customer: "Ana Pérez" });
  });

  it("si el token no tiene permiso, el error queda visible y no se insiste sin fin", async () => {
    await clearMetaEvents();
    meta.fail({ code: 200, message: "(#200) Permissions error" });
    for (let i = 0; i < 5; i++) await reportTenant({ db, wa }, tenant());
    meta.fail(null);
    const r = (await h.call(owner.cookie, "GET", "/api/meta-conversions")).json();
    expect(r.totals.errors).toBe(3);
    expect(r.recent[0].ok).toBe(false);
    expect(r.recent[0].message).toContain("whatsapp_business_manage_events");
  });

  it("«Invalid parameter»: guarda el detalle de Meta y no reintenta el mismo pedido", async () => {
    await clearMetaEvents();
    meta.fail({
      code: 100,
      message: "Invalid parameter",
      error_subcode: 2804050,
      error_user_title: "Página no válida",
      error_user_msg: "La página no está vinculada a la cuenta de WhatsApp Business",
      fbtrace_id: "AbC123",
    });
    for (let i = 0; i < 4; i++) await reportTenant({ db, wa }, tenant());
    meta.fail(null);
    const r = (await h.call(owner.cookie, "GET", "/api/meta-conversions")).json();
    expect(r.totals.errors).toBe(1);
    expect(r.recent[0].message).toContain(
      "Invalid parameter — Página no válida: La página no está vinculada",
    );
    expect(r.recent[0].message).toContain("subcódigo 2804050, fbtrace AbC123");
    // Ya no se intenta: el pedido fallaría igual.
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 0, failed: 0 });
    // La tienda corrige la página: se vuelve a intentar y esta vez se reporta.
    const fixed = await settings({ mode: "real", confirmedNoDuplicates: true, pageId: "1463105" });
    expect(fixed.statusCode, fixed.body).toBe(200);
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 1, failed: 0 });
  });

  it("apagado no envía nada y otra tienda no ve nada", async () => {
    await h.call(owner.cookie, "PUT", "/api/meta-conversions", {
      enabled: false,
      mode: "prueba",
      trigger: "entregado",
    });
    await clearMetaEvents();
    expect(await reportTenant({ db, wa }, tenant())).toEqual({ sent: 0, failed: 0 });

    const other = await h.owner("otra");
    const r = (await h.call(other.cookie, "GET", "/api/meta-conversions")).json();
    expect(r.config.enabled).toBe(false);
    expect(r.numbers).toEqual([]);
    expect(r.recent).toEqual([]);
    const px = await h.call(
      other.cookie,
      "POST",
      `/api/meta-conversions/numbers/${channelId}/pixel`,
    );
    expect(px.statusCode).toBe(404);
  });
});
