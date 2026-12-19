/**
 * Notas de voz en la bandeja: grabación del navegador → Ogg/OPUS, «Enviar como audio» con
 * ElevenLabs y adjuntos de los asesores.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, schema } from "@chatea/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveCallsConfig } from "./calls/elevenlabs.js";
import { toVoiceNote, VoiceError } from "./media/voice.js";
import { client, hasDb, testApp, WEB } from "./test-helpers.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Un segundo de tono, en el formato pedido (como lo grabaría el navegador). */
async function tone(dir: string, ext: string, codec: string[]) {
  const out = join(dir, `tono.${ext}`);
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    ...codec,
    out,
  ]);
  return readFile(out);
}

const isOggOpus = (b: Buffer) =>
  b.subarray(0, 4).toString("latin1") === "OggS" && b.includes(Buffer.from("OpusHead"));

function multipartBody(filename: string, type: string, content: Buffer) {
  const boundary = "----chateavoz";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`;
  return {
    payload: Buffer.concat([Buffer.from(head), content, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe.skipIf(!hasFfmpeg)("conversión a nota de voz", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "chatea-voz-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("convierte webm (Chrome) y mp4 (Safari) a Ogg/OPUS", async () => {
    const webm = await tone(dir, "webm", ["-c:a", "libopus"]);
    const mp4 = await tone(dir, "m4a", ["-c:a", "aac"]);
    for (const input of [webm, mp4]) expect(isOggOpus(await toVoiceNote(input))).toBe(true);
  });

  it("falla con un error claro si el archivo no es audio o falta ffmpeg", async () => {
    await expect(toVoiceNote(Buffer.from("no soy audio"))).rejects.toMatchObject({
      code: "audio_invalido",
    });
    await expect(toVoiceNote(Buffer.from("x"), "/no/existe/ffmpeg")).rejects.toBeInstanceOf(
      VoiceError,
    );
  });
});

describe.skipIf(!hasDb || !hasFfmpeg)("notas de voz en la bandeja", () => {
  let app: FastifyInstance;
  let h: ReturnType<typeof client>;
  let dir: string;
  let mp3: Buffer;
  let webm: Buffer;
  const { db, client: pg } = createDb(process.env.DATABASE_URL ?? "", { max: 2 });
  const tts: { url: string; body: Record<string, unknown> | null; key: string | null }[] = [];
  const callsFetch = (async (url: string, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("xi-api-key");
    if (url.endsWith("/v1/voices")) {
      if (key === "sk_mala") return Response.json({ detail: "invalid" }, { status: 401 });
      return Response.json({
        voices: [
          { voice_id: "v_lib", name: "David C3", category: "premade", labels: { accent: "latin" } },
          { voice_id: "v_mia", name: "Stalin", category: "cloned", labels: {} },
        ],
      });
    }
    if (url.includes("/v1/text-to-speech/")) {
      tts.push({ url, body: JSON.parse(String(init?.body)), key });
      if (url.includes("/v_sin_credito"))
        return Response.json(
          { detail: { status: "quota_exceeded", message: "sin créditos" } },
          { status: 401 },
        );
      return new Response(new Uint8Array(mp3), { headers: { "content-type": "audio/mpeg" } });
    }
    return new Response("no", { status: 500 });
  }) as typeof fetch;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "chatea-voz-app-"));
    mp3 = await tone(dir, "mp3", ["-c:a", "libmp3lame"]);
    webm = await tone(dir, "webm", ["-c:a", "libopus"]);
    app = await testApp({ UPLOAD_DIR: join(dir, "uploads") }, { callsFetch });
    h = client(app);
  });
  afterAll(async () => {
    await app?.close();
    await pg.end();
    await rm(dir, { recursive: true, force: true });
  });

  const upload = (cookie: string, type: string, content: Buffer, query = "") => {
    const b = multipartBody("grabacion", type, content);
    return app.inject({
      method: "POST",
      url: `/api/uploads${query}`,
      headers: { cookie, origin: WEB, "content-type": b.contentType },
      payload: b.payload,
    });
  };

  it("una grabación del navegador se guarda como nota de voz, también si la sube un asesor", async () => {
    const o = await h.owner("voz");
    // Asesor (rol normal) de la misma tienda.
    const a = await h.signUp("asesor");
    const [u] = await db.select().from(schema.user).where(eq(schema.user.email, a.email));
    if (!u) throw new Error("sin usuario");
    await db.insert(schema.member).values({
      id: randomUUID(),
      organizationId: o.org.id,
      userId: u.id,
      role: "member",
      createdAt: new Date(),
    });
    await db
      .update(schema.session)
      .set({ activeOrganizationId: o.org.id })
      .where(eq(schema.session.userId, u.id));

    const res = await upload(a.cookie, "audio/webm;codecs=opus", webm);
    expect(res.statusCode, res.body).toBe(201);
    const up = res.json();
    expect(up).toMatchObject({ kind: "audio", voice: true });
    expect(up.url).toMatch(/\.ogg$/);
    const file = await app.inject({ url: up.url.replace(WEB, "") });
    expect(file.headers["content-type"]).toBe("audio/ogg");
    expect(isOggOpus(file.rawPayload)).toBe(true);

    // Un mp3 adjunto con el clip queda igual; con ?voz=1 se vuelve nota de voz.
    expect((await upload(o.cookie, "audio/mpeg", mp3)).json()).toMatchObject({ voice: false });
    expect((await upload(o.cookie, "audio/mpeg", mp3, "?voz=1")).json().url).toMatch(/\.ogg$/);
    // Una grabación que no es audio no se guarda.
    expect((await upload(o.cookie, "audio/webm", Buffer.from("basura"))).statusCode).toBe(422);
  });

  it("«Enviar como audio»: elige voz, genera la nota de voz y cuida los errores", async () => {
    const o = await h.owner("tts");
    // Sin voz elegida no genera.
    let r = await h.call(o.cookie, "POST", "/api/voice/tts", { text: "Hola" });
    expect(r.json().error).toBe("voz_sin_configurar");

    // Voces de la cuenta con la key que se está pegando: las propias primero.
    const voices = await h.call(o.cookie, "POST", "/api/integrations/llamadas/voices", {
      apiKey: "sk_buena",
    });
    expect(voices.json().voices.map((v: { name: string }) => v.name)).toEqual([
      "Stalin",
      "David C3",
    ]);
    const bad = await h.call(o.cookie, "POST", "/api/integrations/llamadas/voices", {
      apiKey: "sk_mala",
    });
    expect(bad.json().error).toBe("api_key_invalida");

    // Solo voz (sin agente de llamadas) es una conexión válida.
    const wrong = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_buena",
      voiceId: "v_otra",
    });
    expect(wrong.json().error).toBe("voz_no_existe");
    const save = await h.call(o.cookie, "PUT", "/api/integrations/llamadas", {
      apiKey: "sk_buena",
      voiceId: "v_mia",
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(save.json()).toMatchObject({ voiceReady: true, voiceName: "Stalin", ready: false });
    expect((await h.call(o.cookie, "GET", "/api/calls/status")).json()).toEqual({
      ready: false,
      voice: true,
    });

    r = await h.call(o.cookie, "POST", "/api/voice/tts", { text: "Hola Freddy, tu pedido llegó." });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ kind: "audio", voiceName: "Stalin" });
    expect(r.json().url).toMatch(new RegExp(`/api/files/${o.org.id}/[0-9a-f-]{36}\\.ogg$`));
    const sent = tts.at(-1);
    expect(sent?.url).toContain("/v1/text-to-speech/v_mia");
    expect(sent?.key).toBe("sk_buena");
    expect(sent?.body).toMatchObject({ text: "Hola Freddy, tu pedido llegó." });
    const file = await app.inject({ url: r.json().url.replace(WEB, "") });
    expect(isOggOpus(file.rawPayload)).toBe(true);

    // Texto demasiado largo.
    r = await h.call(o.cookie, "POST", "/api/voice/tts", { text: "a".repeat(1001) });
    expect(r.statusCode).toBe(400);
  });

  it("avisa cuando la tienda se quedó sin créditos de ElevenLabs", async () => {
    const o = await h.owner("ttscred");
    // Guardado directo: la voz existía al elegirla y luego se acabaron los créditos.
    await saveCallsConfig(db, o.org.id, process.env.ENCRYPTION_KEY ?? "", {
      apiKey: "sk_buena",
      agentId: "",
      phoneNumberId: "",
      webhookSecret: "",
      voiceId: "v_sin_credito",
      voiceName: "X",
    });
    const r = await h.call(o.cookie, "POST", "/api/voice/tts", { text: "Hola" });
    expect(r.statusCode).toBe(402);
    expect(r.json().error).toBe("sin_creditos");
  });
});
