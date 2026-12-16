/**
 * Ficha de una agencia Servientrega para el cliente (WhatsApp), siempre con el mismo formato:
 *
 *   🏢 *Servientrega Ambato Castillo*
 *   📍 Cuenca 15-06 y Castillo, Centro · Ambato
 *   🕒 Lunes a viernes: 09:00 a 13:00 y 14:00 a 18:00
 *   🗓️ Sábados: 09:00 a 13:00
 *   📞 03-3732000 ext. 3305
 *   🗺️ Ver en el mapa: https://maps.google.com/?q=-1.240756,-78.630987
 *
 * Las líneas sin dato (sin sábados, sin teléfono o sin coordenadas) no se escriben. Se arma en
 * el código para que la IA no invente direcciones ni horarios.
 */
import { directorio, type GeoAgency } from "./agencias-geo.js";

const titleCase = (v: string) =>
  v
    .toLowerCase()
    .replace(/(^|[\s(/-])\p{L}/gu, (c) => c.toUpperCase())
    .replace(/\s(Y|E|De|Del|La|Las|Los|En|A)\s/g, (m) => m.toLowerCase());

/**
 * Horario legible a partir de lo que trae el directorio, escrito de muchas formas
 * («09H00A13H30 -14H30 A18H00», «08HOO A 18H30», «09H00 - 19H00», «13H0»): se toman las horas
 * en orden y se agrupan de a dos → «09:00 a 13:30 y 14:30 a 18:00». Sin horas pares, vacío.
 */
export function prettyHours(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s || /^(no|-+|cerrado|n\/a|sin atenci)/i.test(s)) return "";
  const times = [...s.matchAll(/(\d{1,2})\s*[H:]\s*([0-9O]{1,2})/gi)].map((m) => {
    const h = Number(m[1]);
    const min = (m[2] ?? "").replace(/O/gi, "0").padEnd(2, "0");
    return h <= 24 && Number(min) < 60 ? `${String(h).padStart(2, "0")}:${min}` : "";
  });
  if (!times.length || times.some((t) => !t) || times.length % 2) return "";
  const tramos: string[] = [];
  for (let i = 0; i < times.length; i += 2) tramos.push(`${times[i]} a ${times[i + 1]}`);
  return tramos.join(" y ");
}

/** Teléfono legible; vacío si el dato no parece un teléfono. */
export function prettyPhone(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s || /\dH\d/i.test(s) || (s.match(/\d/g) ?? []).length < 6) return "";
  return s.replace(/\s*EXT\.?\s*/i, " ext. ").replace(/\s+/g, " ");
}

/** WhatsApp de la agencia: solo celulares de Ecuador (09…), que son los que tienen WhatsApp. */
export function agencyWhatsapp(telefono: string | null | undefined): string | null {
  const m = /(?:^|\D)(?:593|0)?(9\d{8})(?!\d)/.exec(String(telefono ?? "").replace(/[\s-]/g, ""));
  return m ? `593${m[1]}` : null;
}

export const mapUrl = (a: Pick<GeoAgency, "lat" | "lon">) =>
  a.lat != null && a.lon != null ? `https://maps.google.com/?q=${a.lat},${a.lon}` : "";

/** Nombre para el cliente: AMBATO_CASTILLO → «Servientrega Ambato Castillo». */
export const agencyName = (a: Pick<GeoAgency, "nombre">) =>
  `Servientrega ${titleCase(a.nombre.replace(/_/g, " "))}`;

/** Agencia del directorio por su registro (NOMBRE---SECTOR---DIRECCIÓN) o su nombre. */
export function agencyFromRegistro(registro: string | null | undefined): GeoAgency | null {
  if (!registro) return null;
  const nombre = registro.split("---")[0]?.trim().toUpperCase() ?? "";
  return directorio().find((x) => x.nombre.toUpperCase() === nombre) ?? null;
}

/** Ficha completa de la agencia (varias líneas). */
export function agencyBlock(a: GeoAgency): string {
  const direccion = [
    titleCase(a.direccion),
    a.sector && a.sector !== a.ciudad ? titleCase(a.sector) : "",
  ]
    .filter(Boolean)
    .join(", ");
  const semana = prettyHours(a.horario);
  const sabado = prettyHours(a.finDeSemana);
  const tel = prettyPhone(a.telefono);
  const mapa = mapUrl(a);
  return [
    `🏢 *${agencyName(a)}*`,
    direccion && `📍 ${direccion}${a.ciudad ? ` · ${titleCase(a.ciudad)}` : ""}`,
    semana && `🕒 Lunes a viernes: ${semana}`,
    sabado && `🗓️ Sábados: ${sabado}`,
    tel && `📞 ${tel}`,
    mapa && `🗺️ Ver en el mapa: ${mapa}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Ficha a partir del registro guardado en el pedido. Si la agencia ya no está en el directorio,
 * se usa lo que quedó en el registro (nombre y dirección).
 */
export function agencyBlockFromRegistro(registro: string | null | undefined): string {
  if (!registro) return "";
  const a = agencyFromRegistro(registro);
  if (a) return agencyBlock(a);
  const [nombre = "", sector = "", direccion = ""] = registro.split("---").map((x) => x.trim());
  if (!nombre) return "";
  return [
    `🏢 *Servientrega ${titleCase(nombre.replace(/_/g, " "))}*`,
    (direccion || sector) && `📍 ${titleCase([direccion, sector].filter(Boolean).join(", "))}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Datos de la agencia por separado (para listas y tablas, no para WhatsApp). */
export interface AgencyDetails {
  name: string;
  address: string;
  /** «lunes a viernes 09:00 a 13:00 y 14:00 a 18:00; sábados 09:00 a 13:00». */
  hours: string;
  phone: string;
  map: string;
}

export function agencyDetailsFromRegistro(
  registro: string | null | undefined,
): AgencyDetails | null {
  if (!registro) return null;
  const a = agencyFromRegistro(registro);
  if (!a) {
    const [nombre = "", sector = "", direccion = ""] = registro.split("---").map((x) => x.trim());
    if (!nombre) return null;
    return {
      name: `Servientrega ${titleCase(nombre.replace(/_/g, " "))}`,
      address: titleCase([direccion, sector].filter(Boolean).join(", ")),
      hours: "",
      phone: "",
      map: "",
    };
  }
  const semana = prettyHours(a.horario);
  const sabado = prettyHours(a.finDeSemana);
  return {
    name: agencyName(a),
    address: [
      titleCase(a.direccion),
      a.sector && a.sector !== a.ciudad ? titleCase(a.sector) : "",
      a.ciudad ? titleCase(a.ciudad) : "",
    ]
      .filter(Boolean)
      .join(", "),
    hours: [semana && `lunes a viernes ${semana}`, sabado && `sábados ${sabado}`]
      .filter(Boolean)
      .join("; "),
    phone: prettyPhone(a.telefono),
    map: mapUrl(a),
  };
}
