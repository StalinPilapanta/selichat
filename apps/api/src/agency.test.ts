import { createDb, schema, withTenant } from "@chatea/db";
import { agencyDays, followupDue } from "@chatea/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoCallDue } from "./calls/auto.js";
import {
  AUTO_DEFAULTS,
  callOutcome,
  signCallWebhook,
  verifyCallSignature,
} from "./calls/elevenlabs.js";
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
  profit: null,
  attempts: 0,
  lastAttempt: null,
  callTimes: [],
  lastCall: null,
  nextAt: null,
  due: false,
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

  it("«Para hoy»: a quién toca gestionar hoy", () => {
    const base = {
      status: "no_contesta" as const,
      nextDay: null,
      lastAttemptDay: null,
      promisedFor: null,
    };
    const today = "2026-12-16";
    expect(followupDue(base, today)).toBe(true);
    // Ya gestionado hoy: sale de la lista hasta mañana.
    expect(followupDue({ ...base, lastAttemptDay: today }, today)).toBe(false);
    expect(followupDue({ ...base, lastAttemptDay: "2026-12-15" }, today)).toBe(true);
    // Agendado: aparece el día que toca (aunque se haya gestionado hoy).
    expect(followupDue({ ...base, nextDay: "2026-12-17" }, today)).toBe(false);
    expect(followupDue({ ...base, nextDay: today, lastAttemptDay: today }, today)).toBe(true);
    // Dijo que retira hoy o después: se revisa al día siguiente.
    expect(followupDue({ ...base, status: "confirmo", promisedFor: today }, today)).toBe(false);
    expect(followupDue({ ...base, status: "confirmo", promisedFor: "2026-12-15" }, today)).toBe(
      true,
    );
    // Ya retiró o no lo quiere: nunca.
    expect(followupDue({ ...base, status: "retirado" }, today)).toBe(false);
    expect(followupDue({ ...base, status: "no_quiere" }, today)).toBe(false);
  });

  it("resumen y mensaje de Telegram", () => {
    const list = [
      row({ id: "a", days: 6, left: 1, status: "no_contesta", name: "Luis Barrera", profit: 12.5 }),
      row({ id: "b", days: 3, left: 4, status: "confirmo", total: "27.99", profit: 8, due: true }),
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
      dueToday: 1,
      pickedUp: 1,
      toCollect: "115.99",
      // Ganancia de lo que falta cobrar: «e» no tiene costos y queda aparte.
      profitToCollect: "20.50",
      profitMissing: 1,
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

    // Gestión registrada por un asesor: queda con quién, por dónde y qué pasó.
    expect(v.orders.find((x) => x.id === nuevo)).toMatchObject({ attempts: 0, due: true });
    const call = await h.call(o.cookie, "POST", `/api/orders/${nuevo}/followups`, {
      channel: "llamada",
      result: "no_contesta",
      note: "timbra y no contesta",
    });
    expect(call.statusCode, call.body).toBe(200);
    let ana = (await get()).orders.find((x) => x.id === nuevo);
    expect(ana).toMatchObject({
      status: "no_contesta",
      attempts: 1,
      due: false, // ya se gestionó hoy
      lastAttempt: { channel: "llamada", result: "no_contesta", note: "timbra y no contesta" },
    });
    expect(ana?.lastAttempt?.byName).toBeTruthy();
    // Volver a llamar: agendado para mañana; contestó y retira el sábado.
    const tomorrow = new Date(Date.now() + DAY).toISOString();
    const ok = await h.call(o.cookie, "POST", `/api/orders/${nuevo}/followups`, {
      channel: "whatsapp",
      result: "retira",
      promisedFor: "2026-12-19",
      nextAt: tomorrow,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    ana = (await get()).orders.find((x) => x.id === nuevo);
    expect(ana).toMatchObject({
      status: "confirmo",
      promisedFor: "2026-12-19",
      attempts: 2,
      due: false,
    });
    expect(ana?.nextAt).toBe(tomorrow);
    // Historial de la gestión, del más reciente al más antiguo (con la llegada de Dropi).
    const hist = (await h.call(o.cookie, "GET", `/api/orders/${nuevo}/followups`)).json().items;
    expect(hist.map((x: { result: string | null }) => x.result)).toEqual([
      "retira",
      "no_contesta",
      null,
    ]);
    expect(hist[1].message).toContain("Llamada: no contesta — timbra y no contesta.");
    // Datos inválidos y «ya retiró» por gestión (detiene recordatorios).
    const badF = await h.call(o.cookie, "POST", `/api/orders/${nuevo}/followups`, {
      channel: "paloma",
      result: "retira",
    });
    expect(badF.statusCode).toBe(400);
    await h.call(o.cookie, "POST", `/api/orders/${nuevo}/followups`, {
      channel: "agencia",
      result: "ya_retiro",
    });
    ana = (await get()).orders.find((x) => x.id === nuevo);
    expect(ana).toMatchObject({ status: "retirado", due: false, attempts: 3 });

    // Otra tienda no ve estos pedidos ni puede anotarlos.
    const other = await h.owner("ajena");
    expect((await h.call(other.cookie, "GET", "/api/orders/agency")).json().orders).toEqual([]);
    const foreign = await h.call(other.cookie, "PUT", `/api/orders/${viejo}/pickup`, {
      status: "no_quiere",
    });
    expect(foreign.statusCode).toBe(404);
    const foreignF = await h.call(other.cookie, "POST", `/api/orders/${nuevo}/followups`, {
      channel: "llamada",
      result: "no_quiere",
    });
    expect(foreignF.statusCode).toBe(404);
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

describe.skipIf(!hasDb)("llamadas con IA (ElevenLabs): retiro en agencia", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  let runAuto: (now?: Date) => Promise<{ placed: number }> = async () => ({ placed: 0 });
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];
  const callsFetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    if (url.includes("/v1/convai/agents/"))
      return Response.json(
        url.endsWith("agent_malo") ? { detail: "not found" } : { name: "Retiro" },
        { status: url.endsWith("agent_malo") ? 404 : 200 },
      );
    if (url.endsWith("/v1/convai/whatsapp/outbound-call"))
      return Response.json({ success: true, message: "ok", conversation_id: "conv_wa" });
    if (url.endsWith("/v1/convai/twilio/outbound-call"))
      return Response.json({
        success: true,
        message: "ok",
        conversation_id: "conv_1",
        callSid: "CA1",
      });
    return new Response("no", { status: 500 });
  }) as typeof fetch;

  beforeAll(async () => {
    app = await testApp(
      {},
      {
        callsFetch,
        onAutoCalls: (run) => {
          runAuto = run;
        },
      },
    );
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
    await pg.end();
  });

  it("configura, llama con los datos del pedido y registra el resultado del webhook", async () => {
    const o = await h.owner("llamadas");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const r = await h.call(o.cookie, "POST", "/api/orders", {
      customer: {
        nombre: "Luis",
        apellido: "Pérez",
        telefono: "0991112233",
        ciudad: "QUITO",
        direccion: "Av. Amazonas 123",
      },
      items: [{ productId: product.json().id, quantity: 2 }],
    });
    const orderId = r.json().order.id as string;

    // Sin configurar no llama.
    let call = await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(call.json().error).toBe("sin_configurar");

    // Agente inexistente: no se guarda.
    const bad = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_test",
      agentId: "agent_malo",
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("agente_no_existe");

    const save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_test",
      agentId: "agent_bueno",
      phoneNumberId: "phnum_1",
      webhookSecret: "wsec_prueba",
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ ready: true, hasWebhookSecret: true, agentName: "Retiro" });
    expect(save.json().webhookUrl).toContain(`/api/webhooks/elevenlabs/${o.org.id}`);
    expect(JSON.stringify(save.json())).not.toContain("sk_test");
    expect((await h.call(o.cookie, "GET", "/api/calls/status")).json()).toEqual({
      ready: true,
      voice: false,
    });

    // Solo pedidos en agencia.
    call = await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(call.json().error).toBe("no_en_agencia");

    await withTenant(db, o.org.id, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ stage: "en_oficina" })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderEvents).values({
        orderId,
        source: "dropi",
        stage: "en_oficina",
        createdAt: new Date(Date.now() - 2 * DAY),
      });
    });
    call = await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(call.statusCode, call.body).toBe(200);
    expect(call.json()).toMatchObject({ to: "+593991112233", conversationId: "conv_1" });
    const sent = calls.find((c) => c.url.endsWith("outbound-call"))?.body as {
      agent_id: string;
      to_number: string;
      conversation_initiation_client_data: { dynamic_variables: Record<string, string> };
    };
    expect(sent).toMatchObject({ agent_id: "agent_bueno", to_number: "+593991112233" });
    expect(sent.conversation_initiation_client_data.dynamic_variables).toMatchObject({
      nombre: "Luis",
      producto: "Mega Red x2",
      cobro: "38.00 dólares",
      dias_restantes: "5",
      selichat_pedido: orderId,
    });
    // Doble clic: no vuelve a llamar enseguida.
    const again = await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(again.json().error).toBe("llamada_reciente");

    // Webhook de fin de llamada: firma obligatoria.
    const event = {
      type: "post_call_transcription",
      event_timestamp: Math.floor(Date.now() / 1000),
      data: {
        conversation_id: "conv_1",
        status: "done",
        transcript: [
          { role: "agent", message: "Hola, ¿hablo con Luis?" },
          { role: "user", message: "Sí, paso el viernes." },
        ],
        metadata: { call_duration_secs: 41 },
        analysis: {
          transcript_summary: "Luis retira el viernes.",
          data_collection_results: {
            resultado: { value: "retira" },
            fecha_retiro: { value: "2026-12-19" },
            nota: { value: "Pasa el viernes en la tarde" },
          },
        },
        conversation_initiation_client_data: { dynamic_variables: { selichat_pedido: orderId } },
      },
    };
    const raw = JSON.stringify(event);
    const hook = (sig: string) =>
      app.inject({
        method: "POST",
        url: `/api/webhooks/elevenlabs/${o.org.id}`,
        headers: { "content-type": "application/json", "elevenlabs-signature": sig },
        payload: raw,
      });
    expect((await hook(signCallWebhook(raw, "otra_clave"))).statusCode).toBe(401);
    const ok = await hook(signCallWebhook(raw, "wsec_prueba"));
    expect(ok.statusCode, ok.body).toBe(200);
    // Repetido (reintento de ElevenLabs): no se duplica.
    expect((await hook(signCallWebhook(raw, "wsec_prueba"))).statusCode).toBe(200);

    const v = (await h.call(o.cookie, "GET", "/api/orders/agency")).json().orders as AgencyOrder[];
    expect(v[0]).toMatchObject({
      status: "confirmo",
      promisedFor: "2026-12-19",
      note: "Pasa el viernes en la tarde",
      attempts: 1,
      lastAttempt: { channel: "llamada", result: "retira", byName: "IA (llamada)" },
    });
    const items = (await h.call(o.cookie, "GET", `/api/orders/${orderId}/followups`)).json()
      .items as { channel: string; message: string; source: string }[];
    expect(items.filter((i) => i.channel === "llamada")).toHaveLength(2);
    expect(items[0]).toMatchObject({ source: "ia" });
    expect(items[0]?.message).toContain("IA (llamada) · Llamada: contestó: retira");

    // Otra tienda no puede llamar a este pedido.
    const other = await h.owner("llamadas-ajena");
    const foreign = await h.call(other.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(foreign.json().error).toBe("sin_configurar");
  });

  it("por WhatsApp: pide la plantilla de permiso y llama al número del cliente", async () => {
    const o = await h.owner("llamadas-wa");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const r = await h.call(o.cookie, "POST", "/api/orders", {
      customer: {
        nombre: "Ana",
        apellido: "Ruiz",
        telefono: "0987654321",
        ciudad: "QUITO",
        direccion: "Av. Amazonas 123",
      },
      items: [{ productId: product.json().id, quantity: 1 }],
    });
    const orderId = r.json().order.id as string;
    await withTenant(db, o.org.id, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ stage: "en_oficina" })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderEvents).values({
        orderId,
        source: "dropi",
        stage: "en_oficina",
        createdAt: new Date(Date.now() - DAY),
      });
    });

    // Sin plantilla no está listo.
    let save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_test",
      agentId: "agent_bueno",
      channel: "whatsapp",
      waPhoneNumberId: "524029457612345",
    });
    expect(save.json()).toMatchObject({ ready: false, channel: "whatsapp" });
    expect((await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {})).json().error).toBe(
      "sin_numero",
    );
    // Nombre de plantilla inválido.
    save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      agentId: "agent_bueno",
      channel: "whatsapp",
      waPhoneNumberId: "524029457612345",
      waTemplate: "Permiso Llamada",
    });
    expect(save.statusCode).toBe(400);
    save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      agentId: "agent_bueno",
      channel: "whatsapp",
      waPhoneNumberId: "524029457612345",
      waTemplate: "permiso_llamada",
    });
    expect(save.json()).toMatchObject({ ready: true, waTemplateLang: "es" });

    const call = await h.call(o.cookie, "POST", `/api/orders/${orderId}/call`, {});
    expect(call.statusCode, call.body).toBe(200);
    expect(call.json()).toMatchObject({ channel: "whatsapp", conversationId: "conv_wa" });
    const sent = calls.find((c) => c.url.endsWith("/whatsapp/outbound-call"))?.body;
    expect(sent).toMatchObject({
      agent_id: "agent_bueno",
      whatsapp_phone_number_id: "524029457612345",
      whatsapp_user_id: "593987654321",
      whatsapp_call_permission_request_template_name: "permiso_llamada",
      whatsapp_call_permission_request_template_language_code: "es",
      conversation_initiation_client_data: {
        dynamic_variables: { nombre: "Ana", selichat_pedido: orderId },
      },
    });
  });

  it("llamada de prueba: llama al número del dueño con un pedido ficticio, sin repiques", async () => {
    const o = await h.owner("llamadas-prueba");
    const path = "/api/integrations/llamadas/test";
    expect((await h.call(o.cookie, "POST", path, { phone: "0987000111" })).json().error).toBe(
      "sin_configurar",
    );
    await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_test",
      agentId: "agent_bueno",
      channel: "whatsapp",
      waPhoneNumberId: "524029457612345",
      waTemplate: "permiso_llamada",
    });
    expect((await h.call(o.cookie, "POST", path, { phone: "12" })).statusCode).toBe(400);
    // El número está en los contactos: el agente lo llama por ese nombre.
    await withTenant(db, o.org.id, (tx) =>
      tx.insert(schema.contacts).values({ phone: "593987000111", profileName: "María Gómez" }),
    );
    const before = calls.length;
    const r = await h.call(o.cookie, "POST", path, {
      phone: "098 700 0111",
      contexto: "Confirma un pedido de 2 colágenos a $49.",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ to: "+593987000111", channel: "whatsapp", nombre: "María" });
    const sent = calls.slice(before).find((c) => c.url.endsWith("/whatsapp/outbound-call"))?.body;
    expect(sent).toMatchObject({
      whatsapp_user_id: "593987000111",
      conversation_initiation_client_data: {
        dynamic_variables: {
          selichat_pedido: "prueba",
          guia: "PRUEBA123",
          nombre: "María",
          contexto: "Confirma un pedido de 2 colágenos a $49.",
        },
      },
    });
    // Un segundo intento enseguida se frena.
    const again = await h.call(o.cookie, "POST", path, { phone: "0987000111" });
    expect(again.json().error).toBe("llamada_reciente");
  });

  it("si rechaza el permiso por WhatsApp queda «no contesta» con nota", () => {
    expect(
      callOutcome({
        type: "post_call_transcription",
        data: {
          status: "failed",
          transcript: [],
          metadata: { termination_reason: "User declined the call permission request." },
        } as never,
      }),
    ).toEqual({
      result: "no_contesta",
      promisedFor: null,
      note: "No aceptó la llamada por WhatsApp.",
    });
  });

  it("firma del webhook: formato de ElevenLabs y vencida", () => {
    const raw = Buffer.from('{"a":1}');
    const t = Math.floor(Date.now() / 1000);
    expect(verifyCallSignature(raw, signCallWebhook('{"a":1}', "s", t), "s")).toBe(true);
    expect(verifyCallSignature(raw, signCallWebhook('{"a":2}', "s", t), "s")).toBe(false);
    expect(verifyCallSignature(raw, signCallWebhook('{"a":1}', "s", t - 3600), "s")).toBe(false);
    expect(verifyCallSignature(raw, undefined, "s")).toBe(false);
  });
  it("llamadas automáticas: a las 4 h y otro día, máximo 2, y no a quien confirmó", async () => {
    const o = await h.owner("llamadas-auto");
    const product = await h.call(o.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const mk = async (nombre: string, telefono: string) => {
      const r = await h.call(o.cookie, "POST", "/api/orders", {
        customer: {
          nombre,
          apellido: "Prueba",
          telefono,
          ciudad: "QUITO",
          direccion: "Av. Amazonas 123",
        },
        items: [{ productId: product.json().id, quantity: 1 }],
      });
      expect(r.statusCode, r.body).toBe(201);
      const id = r.json().order.id as string;
      await withTenant(db, o.org.id, async (tx) => {
        await tx.update(schema.orders).set({ stage: "en_oficina" }).where(eq(schema.orders.id, id));
        await tx.insert(schema.orderEvents).values({
          orderId: id,
          source: "dropi",
          stage: "en_oficina",
          createdAt: new Date(Date.now() - 5 * 3600_000),
        });
      });
      return id;
    };
    const llamar = await mk("Rosa", "0981230001");
    const confirmo = await mk("Pedro", "0981230002");
    await withTenant(db, o.org.id, (tx) =>
      tx
        .update(schema.orders)
        .set({
          pickup: { status: "confirmo", note: "", promisedFor: null, at: new Date().toISOString() },
        })
        .where(eq(schema.orders.id, confirmo)),
    );
    // Todo el día (00:00 a 00:00) para que la prueba no dependa de la hora a la que corre.
    const save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_test",
      agentId: "agent_bueno",
      webhookSecret: "wsec_auto",
      channel: "whatsapp",
      waPhoneNumberId: "524029457612345",
      waTemplate: "permiso_llamada",
      auto: { ...AUTO_DEFAULTS, enabled: true, start: "00:00", end: "00:00", nextAt: "00:00" },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json().auto).toMatchObject({ enabled: true, max: 2, firstDelayH: 4 });
    expect(save.json().initWebhookUrl).toContain(`/api/webhooks/elevenlabs/${o.org.id}/inicio`);
    const initKey = save.json().initWebhookKey as string;
    expect(initKey).toMatch(/^[0-9a-f]{40}$/);

    const to = (id: string) =>
      calls.filter(
        (c) =>
          c.url.endsWith("/whatsapp/outbound-call") &&
          (
            c.body?.conversation_initiation_client_data as {
              dynamic_variables: { selichat_pedido: string };
            }
          )?.dynamic_variables.selichat_pedido === id,
      ).length;
    await runAuto();
    expect(to(llamar)).toBe(1);
    expect(to(confirmo)).toBe(0);
    // Mismo día: no vuelve a llamar.
    await runAuto();
    expect(to(llamar)).toBe(1);
    // Al día siguiente, la segunda; después ya no (máximo 2).
    await runAuto(new Date(Date.now() + 86400_000));
    expect(to(llamar)).toBe(2);
    await runAuto(new Date(Date.now() + 2 * 86400_000));
    expect(to(llamar)).toBe(2);

    const v = (await h.call(o.cookie, "GET", "/api/orders/agency")).json().orders as AgencyOrder[];
    const row = v.find((x) => x.id === llamar);
    expect(row?.callTimes).toHaveLength(2);
    expect(row?.lastCall).toMatchObject({ estado: "iniciada" });

    // La llamada detecta un problema: queda como alerta en la gestión.
    const event = {
      type: "post_call_transcription",
      event_timestamp: Math.floor(Date.now() / 1000),
      data: {
        conversation_id: "conv_auto_1",
        status: "done",
        transcript: [
          { role: "agent", message: "Hola, ¿hablo con Rosa?" },
          { role: "user", message: "Yo no hice ningún pedido." },
        ],
        metadata: { call_duration_secs: 20 },
        analysis: {
          data_collection_results: {
            resultado: { value: "no_quiere" },
            alerta: { value: "no_hizo_pedido" },
            nota: { value: "Dice que no lo pidió" },
          },
        },
        conversation_initiation_client_data: { dynamic_variables: { selichat_pedido: llamar } },
      },
    };
    const raw = JSON.stringify(event);
    const hook = await app.inject({
      method: "POST",
      url: `/api/webhooks/elevenlabs/${o.org.id}`,
      headers: {
        "content-type": "application/json",
        "elevenlabs-signature": signCallWebhook(raw, "wsec_auto"),
      },
      payload: raw,
    });
    expect(hook.statusCode, hook.body).toBe(200);
    const after = (await h.call(o.cookie, "GET", "/api/orders/agency")).json()
      .orders as AgencyOrder[];
    expect(after.find((x) => x.id === llamar)).toMatchObject({
      status: "no_quiere",
      lastCall: { estado: "terminada", alerta: "no_hizo_pedido", result: "no_quiere" },
    });
    expect(after.find((x) => x.id === llamar)?.note).toContain("no hizo ese pedido");

    // Resultados.
    const stats = (await h.call(o.cookie, "GET", "/api/calls/stats?days=30")).json();
    expect(stats).toMatchObject({ calls: 2, called: 1, answered: 1, alerts: 1 });

    // El cliente llama al número de llamadas: el agente recibe los datos de su pedido.
    const init = (key: string, caller: string) =>
      app.inject({
        method: "POST",
        url: `/api/webhooks/elevenlabs/${o.org.id}/inicio`,
        headers: { "content-type": "application/json", "x-selichat-key": key },
        payload: JSON.stringify({ caller_id: caller, called_number: "524029457612345" }),
      });
    expect((await init("otra", "593981230002")).statusCode).toBe(401);
    expect((await init("wsec_auto", "593981230002")).statusCode).toBe(401);
    const known = await init(initKey, "593981230002");
    expect(known.statusCode, known.body).toBe(200);
    expect(known.json().dynamic_variables).toMatchObject({
      nombre: "Pedro",
      selichat_pedido: confirmo,
      contacto: "entrante",
    });
    expect(known.json().conversation_config_override.agent.first_message).toContain("Pedro");
    const unknown = (await init(initKey, "593900000000")).json();
    expect(unknown.dynamic_variables).toMatchObject({ selichat_pedido: "", contacto: "entrante" });
  });

  it("cuándo toca la llamada automática", () => {
    const tz = "America/Guayaquil"; // UTC-5
    const s = AUTO_DEFAULTS; // 09:00–19:00, 4 h, luego 11:00, máximo 2
    const at = (d: string, hm: string) => new Date(`2027-01-${d}T${hm}:00-05:00`);
    const due = (now: Date, over: Partial<Parameters<typeof autoCallDue>[0]> = {}) =>
      autoCallDue({
        now,
        timeZone: tz,
        s,
        arrivedAt: at("05", "10:00").toISOString(),
        status: "avisado",
        promisedFor: null,
        calls: [],
        ...over,
      });
    // Llegó a las 10:00: a las 14:00.
    expect(due(at("05", "13:59"))).toBe(false);
    expect(due(at("05", "14:00"))).toBe(true);
    // Llegó a las 17:00 (las 4 h caen de noche): al día siguiente a las 11:00.
    const night = { arrivedAt: at("05", "17:00").toISOString() };
    expect(due(at("05", "18:30"), night)).toBe(false);
    expect(due(at("06", "10:30"), night)).toBe(false);
    expect(due(at("06", "11:00"), night)).toBe(true);
    // Llegó de madrugada (03:00 → 07:00): ese mismo día a las 11:00.
    const dawn = { arrivedAt: at("05", "03:00").toISOString() };
    expect(due(at("05", "09:30"), dawn)).toBe(false);
    expect(due(at("05", "11:00"), dawn)).toBe(true);
    // Ya se llamó hoy: la siguiente otro día a las 11:00; con 2 llamadas, ninguna más.
    const one = { calls: [at("05", "14:00").toISOString()] };
    expect(due(at("05", "16:00"), one)).toBe(false);
    expect(due(at("06", "10:59"), one)).toBe(false);
    expect(due(at("06", "11:00"), one)).toBe(true);
    expect(due(at("07", "11:00"), { calls: [...one.calls, at("06", "11:00").toISOString()] })).toBe(
      false,
    );
    // Fuera del horario de llamadas, nunca.
    expect(due(at("06", "19:30"), one)).toBe(false);
    // Confirmó que retira: sin fecha no; con fecha futura no; si la fecha pasó, sí.
    expect(due(at("06", "11:00"), { ...one, status: "confirmo" })).toBe(false);
    expect(due(at("06", "11:00"), { ...one, status: "confirmo", promisedFor: "2027-01-07" })).toBe(
      false,
    );
    expect(due(at("06", "11:00"), { ...one, status: "confirmo", promisedFor: "2027-01-05" })).toBe(
      true,
    );
    // Ya retiró o ya no lo quiere: no.
    expect(due(at("05", "14:00"), { status: "retirado" })).toBe(false);
    expect(due(at("05", "14:00"), { status: "no_quiere" })).toBe(false);
  });
});
