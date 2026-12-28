import { randomUUID } from "node:crypto";
import { createDb, schema } from "@chatea/db";
import {
  addonsState,
  billingState,
  extendPaidUntil,
  isPathAllowedWhenBlocked,
  monthlyTotal,
} from "@chatea/shared";
import { count, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addonForRequest } from "./billing/service.js";
import { client, hasDb, testApp, WEB } from "./test-helpers.js";

const DAY = 24 * 3600_000;

describe("complementos", () => {
  const now = new Date("2026-12-28T12:00:00Z");
  const base = {
    trialEndsAt: new Date(now.getTime() - DAY),
    paidUntil: new Date(now.getTime() + 20 * DAY),
    suspended: false,
    exempt: false,
  };

  it("en la prueba vienen todos incluidos sin estar comprados", () => {
    const s = addonsState(
      { ...base, trialEndsAt: new Date(now.getTime() + 5 * DAY), paidUntil: null },
      now,
    );
    expect(s.telegram).toMatchObject({ active: true, included: true, purchased: false, price: 10 });
    expect(s.llamadas.price).toBe(20);
    expect(s.espia.price).toBe(10);
    expect(monthlyTotal(50, s)).toBe(50);
  });

  it("al día: solo los comprados, con su precio propio o el base", () => {
    const s = addonsState(
      { ...base, addons: { telegram: { active: true }, llamadas: { active: true, price: 15 } } },
      now,
    );
    expect(s.telegram.active).toBe(true);
    expect(s.espia).toMatchObject({ active: false, included: false });
    expect(monthlyTotal(50, s)).toBe(75);
  });

  it("vencida o suspendida: ninguno funciona aunque esté comprado", () => {
    const addons = { telegram: { active: true } };
    expect(addonsState({ ...base, paidUntil: null, addons }, now).telegram.active).toBe(false);
    expect(addonsState({ ...base, suspended: true, addons }, now).telegram.active).toBe(false);
  });

  it("sin cobro: solo los marcados desde el admin", () => {
    const s = addonsState(
      { ...base, exempt: true, addons: { telegram: { active: true, price: 0 } } },
      now,
    );
    expect(s.telegram).toMatchObject({ active: true, purchased: true });
    expect(s.llamadas.active).toBe(false);
    expect(s.espia.active).toBe(false);
  });

  it("ignora complementos guardados con otra forma", () => {
    expect(addonsState({ ...base, addons: "basura" }, now).espia.purchased).toBe(false);
  });

  it("qué acciones del API piden complemento", () => {
    expect(addonForRequest("GET", "/api/spy/products?days=7")).toBe("espia");
    expect(addonForRequest("GET", "/api/integrations/telegram")).toBeNull();
    expect(addonForRequest("PUT", "/api/integrations/telegram")).toBe("telegram");
    expect(addonForRequest("DELETE", "/api/integrations/telegram")).toBeNull();
    expect(addonForRequest("POST", "/api/integrations/llamadas/test")).toBe("llamadas");
    // Guardar la voz (notas de voz de la bandeja) no es parte de las llamadas.
    expect(addonForRequest("PUT", "/api/integrations/llamadas")).toBeNull();
    expect(addonForRequest("POST", "/api/orders")).toBeNull();
  });
});

describe("reglas de cobro", () => {
  const now = new Date("2026-05-10T12:00:00Z");
  const sub = (o: object = {}) => ({
    trialEndsAt: new Date(now.getTime() + 5 * DAY),
    paidUntil: null,
    suspended: false,
    exempt: false,
    ...o,
  });
  it("prueba, vencida, al día, suspendida y sin cobro", () => {
    expect(billingState(sub(), now)).toMatchObject({
      status: "prueba",
      daysLeft: 5,
      blocked: false,
    });
    expect(billingState(sub({ trialEndsAt: new Date(now.getTime() - DAY) }), now)).toMatchObject({
      status: "vencida",
      blocked: true,
      daysLeft: 0,
    });
    expect(billingState(sub({ paidUntil: new Date(now.getTime() + 20 * DAY) }), now)).toMatchObject(
      { status: "activa", daysLeft: 20 },
    );
    expect(billingState(sub({ suspended: true, exempt: true }), now).status).toBe("suspendida");
    expect(
      billingState(sub({ exempt: true, trialEndsAt: new Date(now.getTime() - DAY) }), now),
    ).toMatchObject({ status: "sin_cobro", blocked: false });
  });
  it("pagar en la prueba no hace perder días; vencida cuenta desde hoy", () => {
    expect(extendPaidUntil(sub(), 1, now).toISOString()).toBe("2026-06-15T12:00:00.000Z");
    expect(
      extendPaidUntil(
        sub({ trialEndsAt: new Date(now.getTime() - 30 * DAY) }),
        2,
        now,
      ).toISOString(),
    ).toBe("2026-07-10T12:00:00.000Z");
  });
  it("pantallas abiertas con la tienda vencida", () => {
    expect(isPathAllowedWhenBlocked("/panel")).toBe(true);
    expect(isPathAllowedWhenBlocked("/panel/plan/")).toBe(true);
    expect(isPathAllowedWhenBlocked("/panel/configuracion")).toBe(true);
    expect(isPathAllowedWhenBlocked("/panel/pedidos")).toBe(false);
  });
});

describe.skipIf(!hasDb)("Plan, pago y panel del dueño", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const adminEmail = `admin-${randomUUID().slice(0, 8)}@test.local`;
  let adminCookie = "";
  let store: Awaited<ReturnType<ReturnType<typeof client>["owner"]>>;

  beforeAll(async () => {
    app = await testApp({ PLATFORM_ADMIN_EMAILS: `otra@x.com, ${adminEmail.toUpperCase()}` });
    h = client(app);
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: WEB },
      payload: { email: adminEmail, password: "clave-segura-123", name: "Dueño" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const raw = res.headers["set-cookie"];
    adminCookie = (Array.isArray(raw) ? raw : [raw ?? ""]).map((c) => c.split(";")[0]).join("; ");
    store = await h.owner("cobro");
  });
  // Los métodos de pago son de la plataforma: se restauran al terminar (no pisar los reales).
  let savedInstructions: { value: Record<string, unknown> } | undefined;
  beforeAll(async () => {
    [savedInstructions] = await db
      .select({ value: schema.platformSettings.value })
      .from(schema.platformSettings)
      .where(eq(schema.platformSettings.key, "payment_instructions"));
  });
  afterAll(async () => {
    await db
      .delete(schema.platformSettings)
      .where(eq(schema.platformSettings.key, "payment_instructions"));
    if (savedInstructions)
      await db
        .insert(schema.platformSettings)
        .values({ key: "payment_instructions", value: savedInstructions.value });
    await app.close();
    await pg.end();
  });

  const expire = () =>
    db
      .update(schema.subscriptions)
      .set({ trialEndsAt: new Date(Date.now() - DAY), paidUntil: null })
      .where(eq(schema.subscriptions.tenantId, store.org.id));
  const status = async (
    cookie: string,
    method: "GET" | "POST" | "DELETE",
    url: string,
    body?: object,
  ) => (await h.call(cookie, method, url, body)).statusCode;

  it("una tienda nueva empieza con 14 días de prueba", async () => {
    const b = (await h.call(store.cookie, "GET", "/api/billing")).json();
    expect(b).toMatchObject({ status: "prueba", blocked: false, price: 50, trialDays: 14 });
    expect(b.daysLeft).toBeGreaterThanOrEqual(13);
    expect(await status(store.cookie, "GET", "/api/orders")).toBe(200);
  });

  it("vencida: solo Inicio, configuración y pago", async () => {
    await expire();
    const orders = await h.call(store.cookie, "GET", "/api/orders");
    expect(orders.statusCode).toBe(402);
    expect(orders.json().error).toBe("pago_requerido");
    for (const url of ["/api/billing", "/api/settings", "/api/dashboard", "/api/me"])
      expect(await status(store.cookie, "GET", url), url).toBe(200);
  });

  it("el panel del dueño no existe para nadie más (ni con correo sin confirmar)", async () => {
    expect(await status(store.cookie, "GET", "/api/admin/overview")).toBe(404);
    expect(await status(adminCookie, "GET", "/api/admin/me")).toBe(404);
    await db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.email, adminEmail));
    expect(await status(adminCookie, "GET", "/api/admin/me")).toBe(200);
  });

  it("la tienda envía el comprobante y el dueño lo aprueba: vuelve a estar activa", async () => {
    await h.call(adminCookie, "PUT", "/api/admin/payment-instructions", {
      deuna: { enabled: true, numero: "0999999999", titular: "Selichat" },
    });
    const b = (await h.call(store.cookie, "GET", "/api/billing")).json();
    expect(b.instructions.deuna).toMatchObject({ enabled: true, numero: "0999999999" });

    expect(
      await status(store.cookie, "POST", "/api/billing/payments", {
        method: "deuna",
        amount: 50,
        receiptUrl: "https://otro-sitio.com/x.png",
      }),
    ).toBe(400);
    const sent = await h.call(store.cookie, "POST", "/api/billing/payments", {
      method: "deuna",
      amount: 50,
      reference: "DEUNA-123",
    });
    expect(sent.statusCode, sent.body).toBe(201);

    const overview = (await h.call(adminCookie, "GET", "/api/admin/overview")).json();
    const row = overview.stores.find((s: { id: string }) => s.id === store.org.id);
    expect(row).toMatchObject({ status: "vencida", pendingPayments: 1, whatsapp: false });
    expect(row.owner.email).toBe(store.email);
    expect(overview.metrics.pagosPendientes).toBeGreaterThanOrEqual(1);

    const list = (await h.call(adminCookie, "GET", "/api/admin/payments?status=pendiente")).json();
    const p = list.find((x: { tenantId: string }) => x.tenantId === store.org.id);
    expect(p).toMatchObject({ reference: "DEUNA-123", methodLabel: "Deuna", amount: 50 });

    const approve = `/api/admin/payments/${p.id}/approve`;
    expect(await status(adminCookie, "POST", approve, {})).toBe(200);
    // No se aprueba dos veces.
    expect(await status(adminCookie, "POST", approve, {})).toBe(409);

    const after = (await h.call(store.cookie, "GET", "/api/billing")).json();
    expect(after).toMatchObject({ status: "activa", blocked: false });
    expect(after.daysLeft).toBeGreaterThanOrEqual(28);
    expect(await status(store.cookie, "GET", "/api/orders")).toBe(200);
  });

  it("rechazar pide motivo; extender, suspender y sin cobro", async () => {
    const sent = await h.call(store.cookie, "POST", "/api/billing/payments", {
      method: "transferencia",
      amount: 10,
      reference: "X1",
    });
    const reject = `/api/admin/payments/${sent.json().id}/reject`;
    expect(await status(adminCookie, "POST", reject, {})).toBe(400);
    expect(await status(adminCookie, "POST", reject, { reason: "El monto no coincide" })).toBe(200);
    const mine = (await h.call(store.cookie, "GET", "/api/billing")).json();
    expect(mine.payments[0]).toMatchObject({
      status: "rechazado",
      rejectReason: "El monto no coincide",
    });

    const url = `/api/admin/stores/${store.org.id}`;
    const sus = await h.call(adminCookie, "PATCH", url, { action: "suspend", value: true });
    expect(sus.json().status).toBe("suspendida");
    expect(await status(store.cookie, "GET", "/api/orders")).toBe(402);
    await h.call(adminCookie, "PATCH", url, { action: "suspend", value: false });

    await expire();
    const ext = await h.call(adminCookie, "PATCH", url, { action: "extend_trial", days: 7 });
    expect(ext.json()).toMatchObject({ status: "prueba", daysLeft: 7 });

    await expire();
    const ex = await h.call(adminCookie, "PATCH", url, { action: "exempt", value: true });
    expect(ex.json()).toMatchObject({ status: "sin_cobro", blocked: false });

    const manual = await h.call(adminCookie, "POST", `${url}/payments`, {
      method: "dropi",
      amount: 100,
      months: 2,
    });
    expect(manual.statusCode, manual.body).toBe(200);
    // Las acciones del dueño no las puede llamar una tienda.
    const asStore = await h.call(store.cookie, "PATCH", url, { action: "exempt", value: true });
    expect(asStore.statusCode).toBe(404);
  });

  it("el dueño borra una tienda (con su dueño) y cuentas sin tienda", async () => {
    const gone = await h.owner("borrar");
    await h.call(gone.cookie, "POST", "/api/products", {
      name: "Mega Red",
      price: "19",
      currency: "USD",
    });
    const url = `/api/admin/stores/${gone.org.id}`;
    // Una tienda no puede borrar otra (ni la suya) por esta ruta.
    expect(await status(gone.cookie, "DELETE", url, { confirm: gone.org.name })).toBe(404);

    const impact = (await h.call(adminCookie, "GET", `${url}/impact`)).json();
    expect(impact).toMatchObject({ name: gone.org.name, products: 1, members: 1, orders: 0 });

    // Sin el nombre exacto no se borra.
    expect(await status(adminCookie, "DELETE", url, { confirm: "otra" })).toBe(400);
    const del = await h.call(adminCookie, "DELETE", url, {
      confirm: gone.org.name,
      deleteOwner: true,
    });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ deleted: true, ownerDeleted: true });
    const [left] = await db
      .select({ n: count() })
      .from(schema.organization)
      .where(eq(schema.organization.id, gone.org.id));
    expect(left?.n).toBe(0);
    // Sus productos (con RLS) también se fueron.
    const [prods] = await db
      .select({ n: count() })
      .from(schema.products)
      .where(eq(schema.products.tenantId, gone.org.id));
    expect(prods?.n).toBe(0);
    // Su sesión ya no sirve.
    expect(await status(gone.cookie, "GET", "/api/me")).not.toBe(200);
    expect(await status(adminCookie, "DELETE", url, { confirm: gone.org.name })).toBe(404);

    // Cuentas sin tienda: aparecen y se pueden borrar; una con tienda, no.
    const lonely = `solo-${randomUUID().slice(0, 8)}@test.local`;
    await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: WEB },
      payload: { email: lonely, password: "clave-segura-123", name: "Sin tienda" },
    });
    const orphans = (await h.call(adminCookie, "GET", "/api/admin/users/orphans")).json() as {
      id: string;
      email: string;
    }[];
    const o = orphans.find((x) => x.email === lonely);
    expect(o).toBeTruthy();
    expect(orphans.some((x) => x.email === adminEmail)).toBe(false);
    expect(await status(adminCookie, "DELETE", `/api/admin/users/${o?.id}`)).toBe(200);
    const [ownerRow] = await db
      .select({ id: schema.member.userId })
      .from(schema.member)
      .where(eq(schema.member.organizationId, store.org.id));
    expect(await status(adminCookie, "DELETE", `/api/admin/users/${ownerRow?.id}`)).toBe(409);
  });
});
