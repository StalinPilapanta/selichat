import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RATE_RULES } from "./plugins/rate-limit.js";
import { hasDb, testApp, WEB } from "./test-helpers.js";

describe.skipIf(!hasDb)("límite de peticiones", () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  beforeAll(async () => {
    app = await testApp(
      {},
      {
        rateRules: [
          { name: "tts", method: "POST", path: /^\/api\/voice\/tts$/, limit: 2, windowMs: 60_000 },
          { name: "general", path: /^\/api\//, limit: 5, windowMs: 60_000 },
        ],
      },
    );
  });
  afterAll(() => app.close());

  const tts = (cookie?: string) =>
    app.inject({
      method: "POST",
      url: "/api/voice/tts",
      headers: { origin: WEB, ...(cookie ? { cookie } : {}) },
      payload: { text: "hola" },
    });

  it("frena la ruta cara por sesión y no a las demás sesiones", async () => {
    const a = "better-auth.session_token=sesion-a";
    expect((await tts(a)).statusCode).toBe(401);
    expect((await tts(a)).statusCode).toBe(401);
    const third = await tts(a);
    expect(third.statusCode).toBe(429);
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
    expect(third.json()).toMatchObject({ error: "demasiadas_peticiones" });
    expect(third.json().message).toContain("Intenta de nuevo");
    // Otra sesión tiene su propio cupo.
    expect((await tts("better-auth.session_token=sesion-b")).statusCode).toBe(401);
  });

  it("los webhooks y la salud no cuentan", async () => {
    for (let i = 0; i < 8; i++) {
      const r = await app.inject({ method: "GET", url: "/api/health" });
      expect(r.statusCode).toBe(200);
      const w = await app.inject({
        method: "POST",
        url: "/api/webhooks/elevenlabs/x/inicio",
        payload: {},
      });
      expect(w.statusCode).not.toBe(429);
    }
  });

  it("el tope general aplica a cualquier ruta de /api", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++)
      codes.push(
        (
          await app.inject({
            method: "GET",
            url: "/api/conversations",
            headers: { cookie: "better-auth.session_token=sesion-c" },
          })
        ).statusCode,
      );
    expect(codes.slice(0, 5).every((c) => c !== 429)).toBe(true);
    expect(codes.slice(5)).toEqual([429, 429]);
  });

  it("las reglas reales cubren las rutas caras", () => {
    const find = (m: string, p: string) =>
      RATE_RULES.find((r) => (!r.method || r.method === m) && r.path.test(p))?.name;
    expect(find("POST", "/api/voice/tts")).toBe("tts");
    expect(find("POST", "/api/integrations/llamadas/test")).toBe("llamada-prueba");
    expect(find("POST", "/api/agent/simulate")).toBe("ia");
    expect(find("POST", "/api/ai/generate-product")).toBe("ia");
    expect(find("POST", "/api/conversations/abc/messages")).toBe("archivos");
    expect(find("POST", "/api/auth/sign-in/email")).toBe("auth");
    expect(find("GET", "/api/orders")).toBe("general");
  });
});
