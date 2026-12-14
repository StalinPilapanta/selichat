import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, hasDb, testApp, WEB } from "./test-helpers.js";
import { parseEvolution } from "./whatsapp/evolution.js";

const upsert = (id: string, message: object, extra: object = {}) => ({
  event: "messages.upsert",
  instance: "inst",
  data: {
    key: { remoteJid: "593991234567@s.whatsapp.net", fromMe: false, id },
    pushName: "Ana",
    message,
    messageTimestamp: 1795000000,
    ...extra,
  },
});

describe("WhatsApp por QR: conversión del webhook de Evolution", () => {
  it("texto, media, ubicación, mensajes propios, grupos y estados", () => {
    const text = parseEvolution(upsert("A1", { conversation: "Hola" }), "inst");
    expect(text.parsed.messages[0]).toMatchObject({
      waMessageId: "A1",
      from: "593991234567",
      profileName: "Ana",
      type: "text",
      body: "Hola",
      phoneNumberId: "inst",
      referral: null,
    });
    const img = parseEvolution(
      upsert("A2", { imageMessage: { mimetype: "image/jpeg", caption: "mira" } }),
      "inst",
    );
    // El archivo se pide después a Evolution con el id del mensaje.
    expect(img.parsed.messages[0]).toMatchObject({
      type: "image",
      body: "mira",
      media: { waMediaId: "A2", mimeType: "image/jpeg" },
    });
    const loc = parseEvolution(
      upsert("A3", { locationMessage: { degreesLatitude: -0.18, degreesLongitude: -78.4 } }),
      "inst",
    );
    expect(loc.parsed.messages[0]).toMatchObject({
      type: "location",
      data: { latitude: -0.18, longitude: -78.4 },
    });
    // Lo que el dueño escribe desde su celular no es un mensaje del cliente.
    const own = parseEvolution(
      {
        ...upsert("B1", { extendedTextMessage: { text: "Ya te atiendo" } }),
        data: {
          key: { remoteJid: "593991234567@s.whatsapp.net", fromMe: true, id: "B1" },
          message: { extendedTextMessage: { text: "Ya te atiendo" } },
        },
      },
      "inst",
    );
    expect(own.parsed.messages).toHaveLength(0);
    expect(own.own[0]).toMatchObject({
      waMessageId: "B1",
      to: "593991234567",
      body: "Ya te atiendo",
    });
    // Grupos y estados de WhatsApp se ignoran.
    const group = parseEvolution(
      {
        event: "messages.upsert",
        instance: "inst",
        data: { key: { remoteJid: "1203630@g.us", id: "G1" }, message: { conversation: "x" } },
      },
      "inst",
    );
    expect(group.parsed.messages).toHaveLength(0);
    const st = parseEvolution(
      { event: "MESSAGES_UPDATE", instance: "inst", data: { keyId: "X1", status: "READ" } },
      "inst",
    );
    expect(st.parsed.statuses[0]).toMatchObject({ waMessageId: "X1", status: "leido" });
    expect(
      parseEvolution({ event: "connection.update", instance: "inst", data: { state: "open" } }, "i")
        .state,
    ).toBe("conectado");
  });
});

describe.skipIf(!hasDb)("WhatsApp por QR: canal, webhook y envío", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  /** Evolution simulado: guarda lo que se le pide. */
  const evo = {
    calls: [] as { method: string; path: string; body: Record<string, unknown> }[],
    state: "connecting",
    fail: false,
    rejectEdit: false,
  };
  const evolutionFetch = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    evo.calls.push({ method: init?.method ?? "GET", path, body });
    expect(((init?.headers ?? {}) as Record<string, string>).apikey).toBe("clave-evolution");
    const json = (b: object, status = 200) => Response.json(b, { status });
    if (evo.fail) return json({ response: { message: ["sin sesión"] } }, 500);
    if (path === "/instance/create")
      return json({ qrcode: { base64: "data:image/png;base64,QR1" } });
    if (path.startsWith("/instance/connectionState/"))
      return json({ instance: { state: evo.state } });
    if (path.startsWith("/instance/connect/")) return json({ base64: "data:image/png;base64,QR2" });
    if (path.startsWith("/message/sendText/"))
      return json({ key: { id: `OUT${evo.calls.length}` } });
    if (path.startsWith("/chat/updateMessage/") && evo.rejectEdit)
      return json({ response: { message: ["Message not found"] } }, 400);
    return json({});
  }) as typeof fetch;

  beforeAll(async () => {
    app = await testApp(
      { EVOLUTION_URL: "https://evolution.test", EVOLUTION_API_KEY: "clave-evolution" },
      { evolutionFetch },
    );
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  it("conecta por QR, recibe, responde sin ventana de 24 h y pausa el bot si responde el dueño", async () => {
    const o = await h.owner("qr");
    expect((await h.call(o.cookie, "GET", "/api/channels/qr/available")).json()).toEqual({
      available: true,
    });
    // Sin aceptar el aviso de riesgo no se crea.
    const sinAviso = await h.call(o.cookie, "POST", "/api/channels/qr", { name: "Mi número" });
    expect(sinAviso.statusCode).toBe(400);

    const created = await h.call(o.cookie, "POST", "/api/channels/qr", {
      name: "Mi número",
      acceptRisk: true,
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    expect(created.json()).toMatchObject({ state: "conectando", qr: "data:image/png;base64,QR1" });
    const create = evo.calls.find((c) => c.path === "/instance/create");
    const instance = create?.body.instanceName as string;
    const hook = create?.body.webhook as { url: string; headers: Record<string, string> };
    expect(hook.url).toBe(`${WEB}/api/webhooks/evolution/${id}`);
    const secret = hook.headers["x-selichat-secret"] as string;
    const post = (payload: object, key = secret) =>
      app.inject({
        method: "POST",
        url: `/api/webhooks/evolution/${id}`,
        headers: { "x-selichat-secret": key },
        payload,
      });

    // Mientras no se escanea: estado «conectando» con el QR vigente.
    const pending = await h.call(o.cookie, "GET", `/api/channels/${id}/qr`);
    expect(pending.json()).toEqual({ state: "conectando", qr: "data:image/png;base64,QR2" });

    // El webhook exige el secreto del canal.
    expect((await post(upsert("W0", { conversation: "x" }), "otro")).statusCode).toBe(401);

    // Se escaneó: el canal queda activo.
    await post({ event: "connection.update", instance, data: { state: "open" } });
    const list = (await h.call(o.cookie, "GET", "/api/channels")).json();
    expect(list[0]).toMatchObject({ id, kind: "whatsapp_qr", status: "activo" });

    // Entra un mensaje del cliente (y un reintento del mismo no se duplica).
    const inbound = { ...upsert("W1", { conversation: "Hola, info" }), instance };
    expect((await post(inbound)).statusCode).toBe(200);
    await post(inbound);
    const convs = (await h.call(o.cookie, "GET", "/api/conversations")).json();
    expect(convs).toHaveLength(1);
    expect(convs[0]).toMatchObject({ lastMessagePreview: "Hola, info", windowOpen: true });
    const convId = convs[0].id as string;

    // Responder desde la bandeja sale por Evolution, con el número del cliente.
    const sent = await h.call(o.cookie, "POST", `/api/conversations/${convId}/messages`, {
      kind: "text",
      body: "¡Hola Ana!",
    });
    expect(sent.statusCode, sent.body).toBe(201);
    const out = evo.calls.find((c) => c.path === `/message/sendText/${instance}`);
    expect(out?.body).toEqual({ number: "593991234567", text: "¡Hola Ana!" });
    expect(sent.json()).toMatchObject({ status: "enviado" });

    // El cliente lo leyó.
    await post({
      event: "messages.update",
      instance,
      data: { keyId: sent.json().waMessageId, status: "READ" },
    });
    const msgs = (await h.call(o.cookie, "GET", `/api/conversations/${convId}/messages`)).json();
    const list2 = Array.isArray(msgs) ? msgs : msgs.messages;
    expect(list2.find((m: { id: string }) => m.id === sent.json().id).status).toBe("leido");

    // El dueño responde desde su celular: se ve en el chat y el bot queda en pausa.
    await h.call(o.cookie, "PATCH", `/api/conversations/${convId}`, { botPaused: false });
    await post({
      event: "messages.upsert",
      instance,
      data: {
        key: { remoteJid: "593991234567@s.whatsapp.net", fromMe: true, id: "OWN1" },
        message: { conversation: "Te escribo desde el celular" },
        messageTimestamp: 1795000100,
      },
    });
    const after = (await h.call(o.cookie, "GET", `/api/conversations/${convId}`)).json();
    expect(after.botPaused).toBe(true);
    expect(after.lastMessagePreview).toBe("Te escribo desde el celular");

    // Se desvinculó el celular: el canal avisa que hay que volver a escanear.
    await post({ event: "connection.update", instance, data: { state: "close" } });
    const off = (await h.call(o.cookie, "GET", "/api/channels")).json()[0];
    expect(off).toMatchObject({ status: "error" });
    expect(off.lastError).toContain("vuelve a escanear");

    // Eliminar el canal cierra la sesión y borra la instancia.
    expect((await h.call(o.cookie, "DELETE", `/api/channels/${id}`)).statusCode).toBe(204);
    expect(evo.calls.some((c) => c.path === `/instance/delete/${instance}`)).toBe(true);
  });

  it("responder citando, editar y eliminar para todos por QR", async () => {
    const o = await h.owner("qr-msg");
    const created = await h.call(o.cookie, "POST", "/api/channels/qr", {
      name: "Mi número",
      acceptRisk: true,
    });
    const id = created.json().id as string;
    const create = evo.calls.findLast((c) => c.path === "/instance/create");
    if (!create) throw new Error("no se creó la instancia");
    const instance = create.body.instanceName as string;
    const secret = (create.body.webhook as { headers: Record<string, string> }).headers[
      "x-selichat-secret"
    ] as string;
    const post = (payload: object) =>
      app.inject({
        method: "POST",
        url: `/api/webhooks/evolution/${id}`,
        headers: { "x-selichat-secret": secret },
        payload,
      });
    await post({ event: "connection.update", instance, data: { state: "open" } });
    await post({ ...upsert("Q1", { conversation: "¿Cuánto cuesta?" }), instance });
    const convId = (await h.call(o.cookie, "GET", "/api/conversations")).json()[0].id as string;
    const list = async () =>
      (await h.call(o.cookie, "GET", `/api/conversations/${convId}/messages`)).json() as {
        id: string;
        body: string;
        waMessageId: string | null;
        quoted: { body: string } | null;
        data: Record<string, unknown> | null;
      }[];
    const cliente = (await list()).find((m) => m.waMessageId === "Q1");

    // Responder citando: Evolution recibe la clave y el texto del mensaje citado.
    const sent = await h.call(o.cookie, "POST", `/api/conversations/${convId}/messages`, {
      kind: "text",
      body: "Cuesta $27.99",
      replyTo: cliente?.id,
    });
    expect(sent.statusCode, sent.body).toBe(201);
    expect(evo.calls.at(-1)?.body).toEqual({
      number: "593991234567",
      text: "Cuesta $27.99",
      quoted: {
        key: { id: "Q1", remoteJid: "593991234567@s.whatsapp.net", fromMe: false },
        message: { conversation: "¿Cuánto cuesta?" },
      },
    });
    const msgId = sent.json().id as string;
    expect((await list()).find((m) => m.id === msgId)?.quoted?.body).toBe("¿Cuánto cuesta?");

    // Editar: sale por Evolution y queda el texto original guardado.
    const edit = await h.call(o.cookie, "PATCH", `/api/messages/${msgId}`, {
      body: "Cuesta $25.99 hoy",
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(evo.calls.at(-1)).toMatchObject({
      method: "POST",
      path: `/chat/updateMessage/${instance}`,
      body: {
        number: "593991234567",
        key: {
          id: sent.json().waMessageId,
          remoteJid: "593991234567@s.whatsapp.net",
          fromMe: true,
        },
        text: "Cuesta $25.99 hoy",
      },
    });
    expect(edit.json()).toMatchObject({
      body: "Cuesta $25.99 hoy",
      data: { originalBody: "Cuesta $27.99" },
    });
    expect(edit.json().data.editedAt).toBeTruthy();
    const conv = (await h.call(o.cookie, "GET", `/api/conversations/${convId}`)).json();
    expect(conv.lastMessagePreview).toBe("Cuesta $25.99 hoy");

    // Si WhatsApp rechaza el cambio, el texto no cambia.
    evo.rejectEdit = true;
    const rejected = await h.call(o.cookie, "PATCH", `/api/messages/${msgId}`, { body: "otro" });
    evo.rejectEdit = false;
    expect(rejected.statusCode).toBe(502);
    expect((await list()).find((m) => m.id === msgId)?.body).toBe("Cuesta $25.99 hoy");

    // Eliminar para todos: sale por Evolution, queda marcado y la vista previa vuelve atrás.
    const del = await h.call(o.cookie, "DELETE", `/api/messages/${msgId}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(evo.calls.at(-1)).toMatchObject({
      method: "DELETE",
      path: `/chat/deleteMessageForEveryone/${instance}`,
      body: { id: sent.json().waMessageId, remoteJid: "593991234567@s.whatsapp.net", fromMe: true },
    });
    expect(del.json().data.deletedAt).toBeTruthy();
    const after = (await h.call(o.cookie, "GET", `/api/conversations/${convId}`)).json();
    expect(after.lastMessagePreview).toBe("¿Cuánto cuesta?");
    // Ya eliminado: no se edita ni se vuelve a eliminar.
    expect(
      (await h.call(o.cookie, "PATCH", `/api/messages/${msgId}`, { body: "x" })).json().error,
    ).toBe("eliminado");
    expect((await h.call(o.cookie, "DELETE", `/api/messages/${msgId}`)).json().error).toBe(
      "eliminado",
    );
    // Otra tienda no puede tocarlo.
    const other = await h.owner("qr-otra");
    expect((await h.call(other.cookie, "DELETE", `/api/messages/${msgId}`)).statusCode).toBe(404);
  });

  it("si Evolution falla al crear, no queda un canal a medias", async () => {
    const o = await h.owner("qr2");
    evo.fail = true;
    const res = await h.call(o.cookie, "POST", "/api/channels/qr", {
      name: "Falla",
      acceptRisk: true,
    });
    evo.fail = false;
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toContain("sin sesión");
    expect((await h.call(o.cookie, "GET", "/api/channels")).json()).toEqual([]);
  });
});
