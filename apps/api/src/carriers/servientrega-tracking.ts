/**
 * Rastreo público de Servientrega Ecuador (la misma página que va en el aviso de guía):
 * https://www.servientrega.com.ec/Tracking/?guia=…&tipo=GUIA
 *
 * La página trae los movimientos en el HTML, del más reciente al más antiguo:
 *
 *   <div class="timeline-content">
 *     <h6>EN PROCESAMIENTO</h6>
 *     <p>2026-12-26 11:00</p>
 *     <p>Ingresando en Agencia MACHALA_LAS PALMERAS</p>
 *   </div>
 *
 * La hora es de Ecuador (UTC−5, sin horario de verano).
 */
export const TRACKING_URL = "https://www.servientrega.com.ec/Tracking/?guia={guia}&tipo=GUIA";

export interface TrackingMove {
  status: string;
  at: Date;
  text: string;
}

const clean = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();

/** Movimientos del rastreo, del más reciente al más antiguo. */
export function parseTracking(html: string): TrackingMove[] {
  const out: TrackingMove[] = [];
  const blocks = html.split(/class="timeline-content"/).slice(1);
  for (const b of blocks) {
    const status = clean(/<h6[^>]*>([\s\S]*?)<\/h6>/i.exec(b)?.[1] ?? "");
    const ps = [...b.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => clean(m[1] ?? ""));
    const when = ps.find((p) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(p));
    if (!when) continue;
    const [d, t] = when.split(" ");
    const at = new Date(`${d}T${t?.slice(0, 5)}:00-05:00`);
    if (Number.isNaN(at.getTime())) continue;
    const text = ps.filter((p) => p !== when).join(" · ");
    out.push({ status, at, text });
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** Agencia de un movimiento «Ingresando en Agencia TENA_NORTE» (en mayúsculas), o null. */
export function agencyOfMove(text: string): string | null {
  const m = /ingres\w*\s+(?:en|a)\s+agencia\s+(.+)$/i.exec(text.trim());
  return m?.[1] ? m[1].trim().toUpperCase() : null;
}

/** Consulta el rastreo de una guía. Lanza si Servientrega no responde. */
export async function fetchTracking(
  guia: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TrackingMove[]> {
  const url = TRACKING_URL.replace("{guia}", encodeURIComponent(guia));
  const r = await fetchImpl(url, {
    headers: { "user-agent": "Mozilla/5.0 (Selichat; rastreo de guías)" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Servientrega respondió ${r.status}`);
  return parseTracking(await r.text());
}
