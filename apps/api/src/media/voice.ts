/**
 * Notas de voz: WhatsApp solo las muestra como nota de voz (micrófono, onda, transcripción) si
 * llegan en Ogg con el códec OPUS y en mono. Lo grabado en el navegador (webm en Chrome, mp4 en
 * Safari) y lo que genera ElevenLabs (mp3) se convierte aquí con ffmpeg.
 *
 * 24 kbps: una nota de ~2 min queda bajo 512 KB, el tope para que WhatsApp muestre el botón de
 * reproducir en vez del de descarga.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class VoiceError extends Error {
  constructor(
    public code: "sin_ffmpeg" | "audio_invalido",
    message: string,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 60_000;

function run(bin: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => {
      if (err.length < 2000) err += String(d);
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), TIMEOUT_MS);
    p.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        e.code === "ENOENT"
          ? new VoiceError("sin_ffmpeg", "El servidor no tiene ffmpeg para convertir audios.")
          : e,
      );
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new VoiceError("audio_invalido", `No se pudo convertir el audio. ${err.trim()}`));
    });
  });
}

/**
 * Convierte cualquier audio (webm, mp4/m4a, mp3, ogg…) a nota de voz de WhatsApp: Ogg/OPUS mono.
 * Usa archivos temporales porque el mp4 de Safari no se puede leer desde una tubería.
 */
export async function toVoiceNote(input: Buffer, bin = process.env.FFMPEG_PATH || "ffmpeg") {
  const dir = await mkdtemp(join(tmpdir(), "selichat-voz-"));
  try {
    const src = join(dir, "entrada");
    const out = join(dir, "salida.ogg");
    await writeFile(src, input);
    await run(bin, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      src,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "libopus",
      "-b:a",
      "24k",
      "-application",
      "voip",
      "-f",
      "ogg",
      out,
    ]);
    const buf = await readFile(out);
    if (buf.length < 100)
      throw new VoiceError("audio_invalido", "El audio quedó vacío. Graba de nuevo.");
    return buf;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
