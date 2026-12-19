import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Database } from "@chatea/db";
import multipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import type { Auth } from "../auth.js";
import { toVoiceNote, VoiceError } from "../media/voice.js";
import { requireTenant } from "../plugins/tenant.js";

/** Tipos que acepta WhatsApp Cloud API; la extensión sale del tipo, nunca del nombre del archivo. */
const ALLOWED: Record<
  string,
  { ext: string; kind: "image" | "video" | "audio" | "document"; maxMb: number }
> = {
  "image/jpeg": { ext: "jpg", kind: "image", maxMb: 5 },
  "image/png": { ext: "png", kind: "image", maxMb: 5 },
  "image/webp": { ext: "webp", kind: "image", maxMb: 5 },
  "video/mp4": { ext: "mp4", kind: "video", maxMb: 16 },
  "video/3gpp": { ext: "3gp", kind: "video", maxMb: 16 },
  "audio/mpeg": { ext: "mp3", kind: "audio", maxMb: 16 },
  "audio/ogg": { ext: "ogg", kind: "audio", maxMb: 16 },
  "audio/aac": { ext: "aac", kind: "audio", maxMb: 16 },
  "audio/mp4": { ext: "m4a", kind: "audio", maxMb: 16 },
  "application/pdf": { ext: "pdf", kind: "document", maxMb: 16 },
};
/**
 * Grabaciones del navegador: no se guardan tal cual (WhatsApp no las acepta), solo se reciben
 * para convertirlas a nota de voz (Ogg/OPUS).
 */
const RECORDINGS = new Set(["audio/webm", "video/webm", "audio/x-m4a", "audio/wav"]);
const CONTENT_TYPE = Object.fromEntries(Object.entries(ALLOWED).map(([type, v]) => [v.ext, type]));
const MAX_BYTES = 16 * 1024 * 1024;

/** Guarda un archivo de la tienda y devuelve su URL pública. */
export async function saveUpload(
  root: string,
  publicBaseUrl: string,
  tenantId: string,
  buf: Buffer,
  ext: string,
) {
  const name = `${randomUUID()}.${ext}`;
  const dir = join(root, tenantId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), buf);
  return `${publicBaseUrl}/api/files/${tenantId}/${name}`;
}

export async function uploadRoutes(
  app: FastifyInstance,
  opts: { auth: Auth; db: Database; uploadDir: string; publicBaseUrl: string },
) {
  const root = resolve(opts.uploadDir);
  // Cualquier miembro (también los asesores) adjunta archivos desde la bandeja.
  const members = requireTenant(opts.auth, opts.db);
  await app.register(multipart, { limits: { fileSize: MAX_BYTES, files: 1, fields: 0 } });

  /** `?voz=1`: el audio se convierte a nota de voz de WhatsApp (Ogg/OPUS mono). */
  app.post<{ Querystring: { voz?: string } }>(
    "/api/uploads",
    { preHandler: members },
    async (req, reply) => {
      const file = await req.file();
      if (!file) return reply.code(400).send({ error: "archivo_requerido" });
      // «audio/webm;codecs=opus» → «audio/webm»
      const mime = file.mimetype.split(";")[0]?.trim().toLowerCase() ?? "";
      const recording = RECORDINGS.has(mime);
      const voice = recording || (req.query.voz === "1" && ALLOWED[mime]?.kind === "audio");
      const type = voice ? ALLOWED["audio/ogg"] : ALLOWED[mime];
      if (!type) {
        file.file.resume();
        return reply.code(415).send({ error: "tipo_no_permitido" });
      }
      const buf = await file.toBuffer().catch(() => null);
      if (!buf || file.file.truncated)
        return reply.code(413).send({ error: "archivo_muy_grande", maxMb: type.maxMb });
      if (buf.length > type.maxMb * 1024 * 1024)
        return reply.code(413).send({ error: "archivo_muy_grande", maxMb: type.maxMb });

      let out = buf;
      if (voice) {
        try {
          out = await toVoiceNote(buf);
        } catch (e) {
          if (!(e instanceof VoiceError)) throw e;
          req.log.warn({ err: e.message }, "no se pudo convertir la nota de voz");
          return reply
            .code(e.code === "sin_ffmpeg" ? 503 : 422)
            .send({ error: e.code, message: e.message.split(". ")[0] });
        }
      }
      const url = await saveUpload(root, opts.publicBaseUrl, req.ctx.tenantId, out, type.ext);
      return reply.code(201).send({ url, kind: type.kind, bytes: out.length, voice });
    },
  );

  /**
   * Público a propósito: WhatsApp descarga la media por URL sin cookies.
   * Los nombres son UUID aleatorios, así que no se pueden adivinar.
   */
  app.get<{ Params: { tenant: string; name: string } }>(
    "/api/files/:tenant/:name",
    async (req, reply) => {
      const { tenant, name } = req.params;
      const m = name.match(/^[0-9a-f-]{36}\.([a-z0-9]{2,4})$/);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenant) || !m?.[1] || !CONTENT_TYPE[m[1]])
        return reply.code(404).send();
      const path = join(root, tenant, name);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) return reply.code(404).send();
      reply.header("content-type", CONTENT_TYPE[m[1]]);
      reply.header("content-length", info.size);
      reply.header("cache-control", "public, max-age=31536000, immutable");
      reply.header("x-content-type-options", "nosniff");
      return reply.send(createReadStream(path));
    },
  );
}
