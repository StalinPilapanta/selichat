import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isMetaCdn, mediaKey, parseMetaWebhook } from "./meta/pages.js";
import { RealtimeBus } from "./realtime.js";
import { platformVerifyToken } from "./routes/meta-channels.js";
import { client, hasDb, testApp } from "./test-helpers.js";
import { sign } from "./whatsapp/signature.js";

const APP_SECRET = "abcdefabcdefabcdefabcdefabcdef12";
const USER_TOKEN = "EAAG-token-de-usuario-123456789";
const PAGE_TOKEN = "EAAG-token-de-pagina-987654321";
const APP_ID = "111222333";
const PAGE = `77${Date.now()}`;
const IG = `1784${Date.now()}`;

describe("parseMetaWebhook", () => {
  it("mensajes, ecos, entregas y leídos de Messenger", () => {
    const p = parseMetaWebhook({
      object: "page",
      entry: [
        {
          id: "PAGE1",
          messaging: [
            {
              sender: { id: "PSID1" },
              recipient: { id: "PAGE1" },
              timestamp: 1700000000000,
              message: { mid: "m_1", text: "Hola" },
            },
            {
              sender: { id: "PAGE1" },
              recipient: { id: "PSID1" },
              timestamp: 1700000001000,
              message: { mid: "m_2", text: "Hola, ¿en qué te ayudo?", is_echo: true, app_id: 99 },
            },
            {
              sender: { id: "PSID1" },
              recipient: { id: "PAGE1" },
              timestamp: 1700000002000,
              message: {
                mid: "m_3",
                attachments: [
                  { type: "image", payload: { url: "https://scontent.fbcdn.net/x.jpg" } },
                ],
              },
            },
            {
              sender: { id: "PSID1" },
              recipient: { id: "PAGE1" },
              timestamp: 1,
              delivery: { mids: ["m_9"] },
            },
            {
              sender: { id: "PSID1" },
              recipient: { id: "PAGE1" },
              timestamp: 1,
              read: { watermark: 1700000005000 },
            },
            {
              sender: { id: "PSID1" },
              recipient: { id: "PAGE1" },
              timestamp: 1700000003000,
              postback: { title: "Ver precios", payload: "PRECIOS" },
            },
          ],
        },
      ],
    });
    expect(p.network).toBe("messenger");
    expect(p.messages.map((m) => [m.from, m.type, m.body])).toEqual([
      ["fb:PSID1", "text", "Hola"],
      ["fb:PSID1", "image", ""],
      ["fb:PSID1", "text", "Ver precios"],
    ]);
    expect(p.messages[1]?.media?.waMediaId).toBe(mediaKey("https://scontent.fbcdn.net/x.jpg"));
    expect(p.echoes).toMatchObject([{ waMessageId: "m_2", to: "fb:PSID1", appId: "99" }]);
    expect(p.statuses).toMatchObject([{ waMessageId: "m_9", status: "entregado" }]);
    expect(p.reads).toMatchObject([{ phoneNumberId: "PAGE1", contact: "fb:PSID1" }]);
  });

  it("Instagram usa el prefijo ig: y el visto por mensaje", () => {
    const p = parseMetaWebhook({
      object: "instagram",
      entry: [
        {
          id: "IG1",
          messaging: [
            {
              sender: { id: "IGSID" },
              recipient: { id: "IG1" },
              timestamp: 1,
              message: { mid: "ig_1", text: "info" },
            },
            {
              sender: { id: "IGSID" },
              recipient: { id: "IG1" },
              timestamp: 2,
              read: { mid: "ig_out" },
            },
          ],
        },
      ],
    });
    expect(p.messages[0]?.from).toBe("ig:IGSID");
    expect(p.statuses).toMatchObject([{ waMessageId: "ig_out", status: "leido" }]);
  });

  it("solo descarga archivos de los servidores de Meta", () => {
    expect(isMetaCdn("https://scontent.xx.fbcdn.net/v/a.jpg")).toBe(true);
    expect(isMetaCdn("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1")).toBe(true);
    expect(isMetaCdn("https://evil.com/fbcdn.net")).toBe(false);
    expect(isMetaCdn("http://scontent.fbcdn.net/a.jpg")).toBe(false);
  });
});

/** Graph API simulada para páginas: cuentas, suscripciones, envío y perfil. */
function fakeGraph() {
  const sent: { url: string; body: Record<string, unknown>; auth?: string }[] = [];
  let n = 0;
  const f = (async (
    url: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    const auth = init?.headers?.Authorization;
    sent.push({ url, body, auth });
    if (url.includes("/me/accounts"))
      return Response.json({
        data: [
          {
            id: PAGE,
            name: "Vitashop",
            access_token: PAGE_TOKEN,
            tasks: ["MODERATE", "MESSAGING"],
            instagram_business_account: { id: IG, username: "vitashop", name: "Vitashop IG" },
          },
        ],
      });
    if (url.endsWith("/app")) return Response.json({ id: APP_ID });
    if (url.includes("oauth/access_token")) return Response.json({ access_token: USER_TOKEN });
    if (url.includes("/subscribed_apps") || url.includes("/subscriptions"))
      return Response.json({ success: true });
    if (url.endsWith("/messages")) {
      if (body.sender_action) return Response.json({ recipient_id: body.recipient?.id });
      return Response.json({ recipient_id: body.recipient?.id, message_id: `m_out${++n}` });
    }
    if (url.includes("fields=first_name"))
      return Response.json({ first_name: "Luis", last_name: "Pérez" });
    return Response.json({ error: { message: "no simulado" } }, { status: 404 });
  }) as unknown as typeof fetch;
  return { f, sent };
}

describe.skipIf(!hasDb)("Messenger e Instagram", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const graph = fakeGraph();
  const bus = new RealtimeBus();

  beforeAll(async () => {
    app = await testApp({}, { metaFetch: graph.f, bus });
    h = client(app);
  });
  afterAll(async () => app.close());

  it("conecta la página y su Instagram, recibe, responde y pausa la IA con ecos ajenos", async () => {
    const owner = await h.owner("fb");
    const found = await h.call(owner.cookie, "POST", "/api/meta-channels/discover", {
      accessToken: USER_TOKEN,
      appSecret: APP_SECRET,
    });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json().pages).toMatchObject([
      { id: PAGE, connected: false, instagram: { username: "vitashop" } },
    ]);

    const res = await h.call(owner.cookie, "POST", "/api/meta-channels", {
      accessToken: USER_TOKEN,
      appSecret: APP_SECRET,
      pageId: PAGE,
    });
    expect(res.statusCode, res.body).toBe(201);
    const { channels, ready } = res.json();
    expect(ready).toBe(true);
    expect(channels.map((c: { kind: string }) => c.kind).sort()).toEqual([
      "instagram",
      "messenger",
    ]);
    expect(JSON.stringify(channels)).not.toContain(PAGE_TOKEN);
    const messenger = channels.find((c: { kind: string }) => c.kind === "messenger");
    // Se suscribió la página con su token y el webhook de la app con APP_ID|SECRET.
    expect(
      graph.sent.some(
        (s) => s.url.includes(`${PAGE}/subscribed_apps`) && s.auth === `Bearer ${PAGE_TOKEN}`,
      ),
    ).toBe(true);
    expect(
      graph.sent.find((s) => s.url.includes(`${APP_ID}/subscriptions`) && s.body.object === "page")
        ?.body,
    ).toMatchObject({ callback_url: messenger.webhookUrl });

    // La página no vuelve a conectarse.
    const again = await h.call(owner.cookie, "POST", "/api/meta-channels", {
      accessToken: USER_TOKEN,
      appSecret: APP_SECRET,
      pageId: PAGE,
    });
    expect(again.statusCode).toBe(409);

    // Verificación del webhook.
    const verify = await app.inject({
      method: "GET",
      url: `/api/webhooks/meta/${messenger.id}?hub.mode=subscribe&hub.verify_token=${messenger.verifyToken}&hub.challenge=42`,
    });
    expect(verify.body).toBe("42");

    const post = (payload: object, secret = APP_SECRET) => {
      const raw = JSON.stringify(payload);
      return app.inject({
        method: "POST",
        url: `/api/webhooks/meta/${messenger.id}`,
        headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw, secret) },
        payload: raw,
      });
    };
    const event = (ev: object) => ({ object: "page", entry: [{ id: PAGE, messaging: [ev] }] });
    const fromClient = (mid: string, text: string) =>
      event({
        sender: { id: "PSID9" },
        recipient: { id: PAGE },
        timestamp: Date.now(),
        message: { mid, text },
      });
    expect((await post(fromClient("m_in1", "Hola"), "f".repeat(32))).statusCode).toBe(401);
    expect((await post(fromClient("m_in1", "Hola"))).statusCode).toBe(200);
    expect((await post(fromClient("m_in1", "Hola"))).statusCode).toBe(200); // reintento

    const list = (await h.call(owner.cookie, "GET", "/api/conversations")).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ windowOpen: true, contact: { phone: "fb:PSID9" } });
    const convId = list[0].id;

    // El nombre del cliente se pide a Meta aparte.
    await new Promise((r) => setTimeout(r, 300));
    const named = (await h.call(owner.cookie, "GET", "/api/conversations")).json()[0];
    expect(named.contact.profileName).toBe("Luis Pérez");

    // Responder desde la bandeja.
    const out = await h.call(owner.cookie, "POST", `/api/conversations/${convId}/messages`, {
      kind: "text",
      body: "Hola Luis",
    });
    expect(out.statusCode, out.body).toBe(201);
    const sentMsg = graph.sent
      .filter((s) => s.url.endsWith(`${PAGE}/messages`) && s.body.message)
      .at(-1);
    expect(sentMsg?.body).toMatchObject({
      recipient: { id: "PSID9" },
      messaging_type: "RESPONSE",
      message: { text: "Hola Luis" },
    });
    expect(sentMsg?.auth).toBe(`Bearer ${PAGE_TOKEN}`);

    // Eco de nuestra app: no se duplica. Eco de otra app / Business Suite: se guarda y pausa la IA.
    const echo = (mid: string, text: string, appId?: number) =>
      event({
        sender: { id: PAGE },
        recipient: { id: "PSID9" },
        timestamp: Date.now(),
        message: { mid, text, is_echo: true, ...(appId ? { app_id: appId } : {}) },
      });
    await post(echo("m_out1", "Hola Luis", Number(APP_ID)));
    await post(echo("m_human", "Te escribo desde el celular"));
    const msgs = (
      await h.call(owner.cookie, "GET", `/api/conversations/${convId}/messages`)
    ).json();
    expect(msgs.map((m: { body: string }) => m.body)).toEqual([
      "Hola",
      "Hola Luis",
      "Te escribo desde el celular",
    ]);
    const detail = (await h.call(owner.cookie, "GET", `/api/conversations/${convId}`)).json();
    expect(detail.botPaused).toBe(true);

    // Leído hasta (watermark).
    await post(
      event({
        sender: { id: "PSID9" },
        recipient: { id: PAGE },
        timestamp: Date.now(),
        read: { watermark: Date.now() + 1000 },
      }),
    );
    const after = (
      await h.call(owner.cookie, "GET", `/api/conversations/${convId}/messages`)
    ).json();
    expect(after.find((m: { body: string }) => m.body === "Hola Luis").status).toBe("leido");

    expect((await h.call(owner.cookie, "GET", "/api/meta-channels")).json()).toHaveLength(2);
    const del = await h.call(owner.cookie, "DELETE", `/api/meta-channels/${messenger.id}`);
    expect(del.statusCode).toBe(204);
    expect((await h.call(owner.cookie, "GET", "/api/meta-channels")).json()).toHaveLength(1);
  });
});

describe.skipIf(!hasDb)(
  "Messenger e Instagram con la app de Selichat («Conectar con Facebook»)",
  () => {
    const SELICHAT_APP = "999888777";
    const SELICHAT_SECRET = "0123456789abcdef0123456789abcdef";
    const TOKEN = "EAAG-token-de-la-tienda-555";
    const stamp = Date.now();
    // Dos tiendas, cada una con su página; la tienda A además tiene una página que no eligió.
    const PAGE_A = `55${stamp}`;
    const IG_A = `1785${stamp}`;
    const PAGE_A_OTRA = `56${stamp}`;
    const PAGE_B = `57${stamp}`;
    let chosen: string[] = [];
    const sent: { url: string; method: string; body: Record<string, unknown>; auth?: string }[] =
      [];
    const f = (async (
      url: string,
      init?: { method?: string; body?: string; headers?: Record<string, string> },
    ) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      sent.push({ url, method: init?.method ?? "GET", body, auth: init?.headers?.Authorization });
      if (url.includes("oauth/access_token")) {
        if (url.includes("code=vencido"))
          return Response.json({ error: { message: "expired", code: 100 } }, { status: 400 });
        return Response.json({ access_token: TOKEN });
      }
      if (url.includes("debug_token"))
        return Response.json({
          data: {
            is_valid: true,
            app_id: url.includes("otra-app") ? "123" : SELICHAT_APP,
            granular_scopes: [{ scope: "pages_messaging", target_ids: chosen }],
          },
        });
      if (url.includes("/me/accounts"))
        return Response.json({
          data: [
            {
              id: PAGE_A,
              name: "Tienda A",
              access_token: "EAAG-pagina-A",
              tasks: ["MODERATE"],
              instagram_business_account: { id: IG_A, username: "tienda_a" },
            },
            { id: PAGE_A_OTRA, name: "Otra de A", access_token: "EAAG-otra", tasks: ["MODERATE"] },
          ],
        });
      // Página que `me/accounts` no lista (usuario del sistema): se pide por id.
      if (url.includes(`/${PAGE_B}?fields=`))
        return Response.json({ id: PAGE_B, name: "Tienda B", access_token: "EAAG-pagina-B" });
      if (url.includes("/subscribed_apps") || url.includes("/subscriptions"))
        return Response.json({ success: true });
      if (url.includes("fields=first_name")) return Response.json({ first_name: "Ana" });
      return Response.json({ error: { message: "no simulado" } }, { status: 404 });
    }) as unknown as typeof fetch;

    let app: FastifyInstance;
    let h: ReturnType<typeof client>;
    beforeAll(async () => {
      app = await testApp(
        {
          META_APP_ID: SELICHAT_APP,
          META_APP_SECRET: SELICHAT_SECRET,
          META_MSG_CONFIG_ID: "cfg_msg_1",
        },
        { metaFetch: f },
      );
      h = client(app);
    });
    afterAll(async () => app.close());

    const hook = (payload: object, secret = SELICHAT_SECRET) => {
      const raw = JSON.stringify(payload);
      return app.inject({
        method: "POST",
        url: "/api/webhooks/meta",
        headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw, secret) },
        payload: raw,
      });
    };
    const msg = (owner: string, psid: string, mid: string, text: string) => ({
      id: owner,
      messaging: [
        {
          sender: { id: psid },
          recipient: { id: owner },
          timestamp: Date.now(),
          message: { mid, text },
        },
      ],
    });

    it("conecta solo las páginas elegidas y reparte el webhook de plataforma por tienda", async () => {
      const a = await h.owner("fba");
      const b = await h.owner("fbb");
      expect((await h.call(a.cookie, "GET", "/api/meta-channels/facebook")).json()).toMatchObject({
        available: true,
        appId: SELICHAT_APP,
        configId: "cfg_msg_1",
      });

      // Código vencido.
      const bad = await h.call(a.cookie, "POST", "/api/meta-channels/facebook", {
        code: "vencido-123456",
      });
      expect(bad.json().error).toBe("codigo_invalido");

      // Tienda A eligió solo su página principal (con Instagram).
      chosen = [PAGE_A];
      const ra = await h.call(a.cookie, "POST", "/api/meta-channels/facebook", {
        code: "codigo-a-123456",
      });
      expect(ra.statusCode, ra.body).toBe(201);
      expect(ra.json().ready).toBe(true);
      const chA = ra.json().channels as { kind: string; accountId: string; viaSelichat: boolean }[];
      expect(chA.map((c) => c.accountId).sort()).toEqual([IG_A, PAGE_A].sort());
      expect(chA.every((c) => c.viaSelichat)).toBe(true);
      expect(JSON.stringify(ra.json())).not.toContain("EAAG-");
      // La página se suscribió con su token y la app al webhook de plataforma.
      expect(
        sent.some(
          (s) => s.url.includes(`${PAGE_A}/subscribed_apps`) && s.auth === "Bearer EAAG-pagina-A",
        ),
      ).toBe(true);
      const sub = sent.find(
        (s) => s.url.includes(`${SELICHAT_APP}/subscriptions`) && s.body.object === "page",
      );
      expect(sub?.body.callback_url).toMatch(/\/api\/webhooks\/meta$/);
      expect(
        sent.some(
          (s) => s.url.includes(`${SELICHAT_APP}/subscriptions`) && s.body.object === "instagram",
        ),
      ).toBe(true);

      // Un token de usuario de otra app no sirve.
      chosen = [PAGE_B];
      const foreign = await h.call(b.cookie, "POST", "/api/meta-channels/facebook", {
        accessToken: "EAAG-token-de-otra-app-1234",
      });
      expect(foreign.json().error).toBe("codigo_invalido");

      // Tienda B entrega el token del popup (configuración con token de usuario); su página no
      // sale en me/accounts y se pide por id.
      const rb = await h.call(b.cookie, "POST", "/api/meta-channels/facebook", {
        accessToken: "EAAG-token-de-usuario-B-1234",
      });
      expect(rb.statusCode, rb.body).toBe(201);
      expect(rb.json().channels.map((c: { accountId: string }) => c.accountId)).toEqual([PAGE_B]);

      // La página de A no se puede conectar en otra tienda.
      chosen = [PAGE_A];
      const dup = await h.call(b.cookie, "POST", "/api/meta-channels/facebook", {
        code: "codigo-c-123456",
      });
      expect(dup.statusCode).toBe(409);

      // Verificación del webhook de plataforma.
      const token = platformVerifyToken(SELICHAT_SECRET);
      const ok = await app.inject({
        url: `/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=77`,
      });
      expect(ok.body).toBe("77");
      expect(
        (
          await app.inject({
            url: "/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1",
          })
        ).statusCode,
      ).toBe(403);

      // Un solo POST con eventos de las dos tiendas: cada una recibe lo suyo.
      const payload = {
        object: "page",
        entry: [
          msg(PAGE_A, "PSA", `mA${stamp}`, "Hola A"),
          msg(PAGE_B, "PSB", `mB${stamp}`, "Hola B"),
        ],
      };
      expect((await hook(payload, "f".repeat(32))).statusCode).toBe(401);
      expect((await hook(payload)).statusCode).toBe(200);
      const listA = (await h.call(a.cookie, "GET", "/api/conversations")).json();
      const listB = (await h.call(b.cookie, "GET", "/api/conversations")).json();
      expect(listA.map((c: { contact: { phone: string } }) => c.contact.phone)).toEqual(["fb:PSA"]);
      expect(listB.map((c: { contact: { phone: string } }) => c.contact.phone)).toEqual(["fb:PSB"]);

      // Instagram de A también llega por el webhook de plataforma.
      await hook({ object: "instagram", entry: [msg(IG_A, "IGS", `iA${stamp}`, "Hola IG")] });
      expect((await h.call(a.cookie, "GET", "/api/conversations")).json()).toHaveLength(2);

      // Al quitar los dos canales de la página, la app deja de estar suscrita a ella.
      for (const c of (await h.call(a.cookie, "GET", "/api/meta-channels")).json() as {
        id: string;
      }[])
        expect((await h.call(a.cookie, "DELETE", `/api/meta-channels/${c.id}`)).statusCode).toBe(
          204,
        );
      expect(
        sent.filter((s) => s.method === "DELETE" && s.url.includes(`${PAGE_A}/subscribed_apps`)),
      ).toHaveLength(1);
    });
  },
);
