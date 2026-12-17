import { createDb, schema, withTenant } from "@chatea/db";
import { decryptSecret } from "@chatea/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";
import { client, hasDb, testApp } from "./test-helpers.js";

const APP_ID = "3759000000000001";
const APP_SECRET = "0123456789abcdef0123456789abcdef";
const CONFIG_ID = "555000111";
const APP_TOKEN = `${APP_ID}|${APP_SECRET}`;
const GOOD_CODE = "AQB-codigo-bueno-del-popup";
const BIZ_TOKEN = "EAAB-token-de-integracion-del-negocio-123";
const WABA = "424242424242";
const ES_ENV = { META_APP_ID: APP_ID, META_APP_SECRET: APP_SECRET, META_ES_CONFIG_ID: CONFIG_ID };

type Call = { method: string; url: string; auth: string; body: Record<string, unknown> };

/** Meta simulado para el flujo de Embedded Signup. */
function fakeMeta(state: { pnid: string; phoneStatus: string }) {
  const calls: Call[] = [];
  const f = (async (
    rawUrl: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ) => {
    const c: Call = {
      method: init?.method ?? "GET",
      url: rawUrl.replace(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\//, ""),
      auth: init?.headers?.Authorization?.replace("Bearer ", "") ?? "",
      body: init?.body ? JSON.parse(init.body) : {},
    };
    calls.push(c);
    const err = (status: number, code: number, message: string) =>
      Response.json({ error: { message, code } }, { status });
    const { pnid } = state;

    if (c.url.startsWith("oauth/access_token")) {
      const q = new URLSearchParams(c.url.split("?")[1]);
      if (q.get("client_id") !== APP_ID || q.get("client_secret") !== APP_SECRET)
        return err(400, 1, "Error validating client secret");
      return q.get("code") === GOOD_CODE
        ? Response.json({ access_token: BIZ_TOKEN, token_type: "bearer" })
        : err(400, 100, "Invalid verification code format.");
    }
    if (c.url.startsWith("debug_token"))
      return c.auth === APP_TOKEN
        ? Response.json({
            data: {
              is_valid: true,
              app_id: APP_ID,
              type: "SYSTEM_USER",
              granular_scopes: [
                { scope: "whatsapp_business_management", target_ids: [WABA] },
                { scope: "whatsapp_business_messaging", target_ids: [WABA] },
              ],
            },
          })
        : err(400, 190, "token de app malo");
    if (c.url.startsWith(`${APP_ID}/subscriptions`))
      return c.auth === APP_TOKEN
        ? Response.json(c.method === "GET" ? { data: [] } : { success: true })
        : err(400, 190, "token de app malo");

    // De aquí en adelante, solo con el token del negocio.
    if (c.auth !== BIZ_TOKEN) return err(401, 190, "Invalid OAuth access token");
    if (c.url.startsWith("app?")) return Response.json({ id: APP_ID, name: "Selichat" });
    if (c.url.startsWith(`${WABA}/phone_numbers`))
      return Response.json({
        data: [
          {
            id: pnid,
            display_phone_number: "+593 99 555 0000",
            verified_name: "Tienda ES",
            status: state.phoneStatus,
          },
        ],
      });
    if (c.url === `${WABA}/subscribed_apps`) return Response.json({ success: true });
    if (c.url === `${pnid}/register`) return Response.json({ success: true });
    if (c.url.startsWith(`${pnid}?fields=display_phone_number`))
      return Response.json({
        id: pnid,
        display_phone_number: "+593 99 555 0000",
        verified_name: "Tienda ES",
      });
    if (c.url === pnid && c.method === "POST") return Response.json({ success: true });
    return err(404, 0, `no simulado ${c.method} ${c.url}`);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe.skipIf(!hasDb)("WhatsApp Embedded Signup", () => {
  const state = { pnid: "", phoneStatus: "PENDING" };
  const meta = fakeMeta(state);
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const key = loadEnv({ ...process.env, NODE_ENV: "test" }).ENCRYPTION_KEY;
  let app: FastifyInstance;
  let bare: FastifyInstance;
  let h: ReturnType<typeof client>;
  let owner: Awaited<ReturnType<ReturnType<typeof client>["owner"]>>;

  beforeAll(async () => {
    app = await testApp(ES_ENV, { metaFetch: meta.f });
    // Sin variables META_*: el endpoint y el botón no existen.
    bare = await testApp(
      { META_APP_ID: "", META_APP_SECRET: "", META_ES_CONFIG_ID: "" },
      { metaFetch: meta.f },
    );
    h = client(app);
    owner = await h.owner("es");
  });
  afterAll(async () => {
    await app.close();
    await bare.close();
    await pg.end();
  });
  beforeEach(() => {
    state.pnid = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    state.phoneStatus = "PENDING";
    meta.calls.length = 0;
  });

  const connect = (body: object) =>
    h.call(owner.cookie, "POST", "/api/channels/embedded-signup", body);

  it("expone la configuración pública (sin el secreto) para mostrar el botón", async () => {
    const res = await h.call(owner.cookie, "GET", "/api/channels/embedded-signup");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      available: true,
      appId: APP_ID,
      configId: CONFIG_ID,
      graphVersion: "v27.0",
    });
    expect(res.body).not.toContain(APP_SECRET);
  });

  it("cambia el code por token, registra, suscribe, configura el webhook y guarda cifrado", async () => {
    const res = await connect({
      code: GOOD_CODE,
      phoneNumberId: state.pnid,
      wabaId: WABA,
      name: "Ventas",
    });
    expect(res.statusCode, res.body).toBe(201);
    const ch = res.json();
    expect(ch).toMatchObject({
      name: "Ventas",
      phoneNumberId: state.pnid,
      wabaId: WABA,
      displayPhone: "+593 99 555 0000",
      verifiedName: "Tienda ES",
      status: "activo",
      register: { ok: true },
      setup: { ready: true, subscribed: { ok: true }, webhook: { ok: true } },
    });
    // Nada secreto en la respuesta.
    for (const secret of [BIZ_TOKEN, APP_SECRET, GOOD_CODE]) expect(res.body).not.toContain(secret);

    const exchange = meta.calls.find((c) => c.url.startsWith("oauth/access_token"));
    expect(exchange?.url).not.toContain("redirect_uri");
    const reg = meta.calls.find((c) => c.url === `${state.pnid}/register`);
    expect(reg?.body).toMatchObject({ messaging_product: "whatsapp" });
    expect(String(reg?.body.pin)).toMatch(/^\d{6}$/);
    expect(meta.calls.some((c) => c.method === "POST" && c.url === `${WABA}/subscribed_apps`)).toBe(
      true,
    );
    const override = meta.calls.find((c) => c.method === "POST" && c.url === state.pnid);
    expect(override?.body).toEqual({
      webhook_configuration: { override_callback_uri: ch.webhookUrl, verify_token: ch.verifyToken },
    });

    const [row] = await withTenant(db, owner.org.id, (tx) =>
      tx.select().from(schema.channels).where(eq(schema.channels.id, ch.id)),
    );
    if (!row) throw new Error("sin canal");
    // Cifrado: el texto plano no aparece en la base, pero se puede descifrar.
    expect(row.accessTokenEnc).not.toContain(BIZ_TOKEN);
    expect(row.appSecretEnc).not.toContain(APP_SECRET);
    expect(decryptSecret(row.accessTokenEnc, key)).toBe(BIZ_TOKEN);
    expect(decryptSecret(row.appSecretEnc, key)).toBe(APP_SECRET);
    expect(row.twoStepPinEnc).not.toBe(reg?.body.pin);
    expect(decryptSecret(row.twoStepPinEnc ?? "", key)).toBe(reg?.body.pin);

    const audit = await withTenant(db, owner.org.id, (tx) =>
      tx
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, "channel.created_embedded"),
            eq(schema.auditLog.target, ch.id),
          ),
        ),
    );
    expect(audit).toHaveLength(1);
  });

  it("no vuelve a registrar un número que ya está conectado en Meta", async () => {
    state.phoneStatus = "CONNECTED";
    const res = await connect({ code: GOOD_CODE, phoneNumberId: state.pnid, wabaId: WABA });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().name).toBe("WhatsApp principal");
    expect(meta.calls.some((c) => c.url.endsWith("/register"))).toBe(false);
  });

  it("code inválido → 400 en español y sin canal", async () => {
    const res = await connect({
      code: "AQB-codigo-vencido-xxx",
      phoneNumberId: state.pnid,
      wabaId: WABA,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "whatsapp_token_invalido" });
    expect(res.json().detail).toContain("Conectar con Facebook");
    const list = (await h.call(owner.cookie, "GET", "/api/channels")).json() as {
      phoneNumberId: string;
    }[];
    expect(list.some((c) => c.phoneNumberId === state.pnid)).toBe(false);
  });

  it("número de otra cuenta de WhatsApp → 400 sin_permiso", async () => {
    const res = await connect({ code: GOOD_CODE, phoneNumberId: "99999999", wabaId: WABA });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "whatsapp_sin_permiso" });
  });

  it("número ya conectado → 409 sin gastar el code", async () => {
    const first = await connect({ code: GOOD_CODE, phoneNumberId: state.pnid, wabaId: WABA });
    expect(first.statusCode).toBe(201);
    meta.calls.length = 0;
    const other = await h.owner("es2");
    const res = await h.call(other.cookie, "POST", "/api/channels/embedded-signup", {
      code: GOOD_CODE,
      phoneNumberId: state.pnid,
      wabaId: WABA,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "numero_ya_conectado" });
    expect(meta.calls).toHaveLength(0);
  });

  it("datos inválidos → 400", async () => {
    const res = await connect({ code: "x", phoneNumberId: "abc", wabaId: WABA });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("datos_invalidos");
  });

  it("sin variables META_* → 404 y la web no muestra el botón", async () => {
    const hb = client(bare);
    const o = await hb.owner("sin-es");
    const cfg = await hb.call(o.cookie, "GET", "/api/channels/embedded-signup");
    expect(cfg.statusCode).toBe(404);
    const res = await hb.call(o.cookie, "POST", "/api/channels/embedded-signup", {
      code: GOOD_CODE,
      phoneNumberId: state.pnid,
      wabaId: WABA,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "embedded_signup_no_configurado" });
  });

  it("la conexión manual sigue igual (token + App Secret propios)", async () => {
    const res = await h.call(owner.cookie, "POST", "/api/channels", {
      name: "Manual",
      phoneNumberId: state.pnid,
      wabaId: WABA,
      accessToken: BIZ_TOKEN,
      appSecret: APP_SECRET,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).not.toHaveProperty("register");
    const audit = await withTenant(db, owner.org.id, (tx) =>
      tx
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, "channel.created"),
            eq(schema.auditLog.target, res.json().id),
          ),
        ),
    );
    expect(audit).toHaveLength(1);
  });
});
