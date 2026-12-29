import { businessTypeOf, withBusinessType } from "@chatea/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { client, hasDb, testApp } from "./test-helpers.js";

describe.skipIf(!hasDb)("Tipo de negocio", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  beforeAll(async () => {
    app = await testApp();
    h = client(app);
  });
  afterAll(() => app.close());

  it("por defecto es dropshipping; al elegir restaurante pasa a stock propio y cambia los pasos", async () => {
    const o = await h.owner("negocio");
    expect((await h.call(o.cookie, "GET", "/api/business")).json()).toEqual({
      type: "dropshipping",
    });
    const d0 = (await h.call(o.cookie, "GET", "/api/dashboard")).json();
    expect(d0.business).toBe("dropshipping");
    expect(d0.setup.delivery).toBe(false);

    const put = await h.call(o.cookie, "PUT", "/api/business", { type: "restaurante" });
    expect(put.statusCode, put.body).toBe(200);
    expect((await h.call(o.cookie, "GET", "/api/business")).json()).toEqual({
      type: "restaurante",
    });
    expect((await h.call(o.cookie, "GET", "/api/settings/store")).json().inventoryMode).toBe(
      "propio",
    );
    expect((await h.call(o.cookie, "GET", "/api/dashboard")).json().business).toBe("restaurante");

    // Volver a dropshipping vuelve a Dropi.
    await h.call(o.cookie, "PUT", "/api/business", { type: "dropshipping" });
    expect((await h.call(o.cookie, "GET", "/api/settings/store")).json().inventoryMode).toBe(
      "dropshipping",
    );
  });

  it("los tipos que aún no existen no se pueden elegir", async () => {
    const o = await h.owner("negocio2");
    const r = await h.call(o.cookie, "PUT", "/api/business", { type: "citas" });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain("todavía no");
    expect((await h.call(o.cookie, "PUT", "/api/business", { type: "x" })).statusCode).toBe(400);
  });

  it("lee y escribe la metadata sin perder lo demás", () => {
    expect(businessTypeOf(null, "propio")).toBe("tienda");
    expect(businessTypeOf("no-json", null)).toBe("dropshipping");
    expect(businessTypeOf('{"businessType":"restaurante"}', "dropshipping")).toBe("restaurante");
    expect(JSON.parse(withBusinessType('{"otro":1}', "tienda"))).toEqual({
      otro: 1,
      businessType: "tienda",
    });
  });
});
