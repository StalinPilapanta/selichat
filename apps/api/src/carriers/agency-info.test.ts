import { describe, expect, it } from "vitest";
import { directorio } from "./agencias-geo.js";
import {
  agencyBlock,
  agencyBlockFromRegistro,
  agencyDetailsFromRegistro,
  prettyHours,
  prettyPhone,
} from "./agency-info.js";

describe("ficha de agencia para el cliente", () => {
  it("arma nombre, dirección, horarios, teléfono y mapa", () => {
    const a = directorio().find((x) => x.nombre === "AMBATO_CASTILLO");
    if (!a) throw new Error("falta la agencia AMBATO_CASTILLO en el directorio");
    expect(agencyBlock(a)).toBe(
      [
        "🏢 *Servientrega Ambato Castillo*",
        "📍 Cuenca 15-06 y Castillo, Centro · Ambato",
        "🕒 Lunes a viernes: 09:00 a 13:00 y 14:00 a 18:00",
        "🗓️ Sábados: 09:00 a 13:00",
        "📞 03-3732000 ext. 3305",
        "🗺️ Ver en el mapa: https://maps.google.com/?q=-1.240756,-78.630987",
      ].join("\n"),
    );
    // Desde el registro guardado en el pedido sale la misma ficha.
    expect(agencyBlockFromRegistro(a.registro)).toBe(agencyBlock(a));
    // Sin líneas en blanco: la IA la envía en una sola burbuja.
    expect(agencyBlock(a)).not.toMatch(/\n\s*\n/);
  });

  it("normaliza los horarios mal escritos del directorio", () => {
    expect(prettyHours("09H00 A 13H00 - 14H00 A 18H0")).toBe("09:00 a 13:00 y 14:00 a 18:00");
    expect(prettyHours("09H00 A14HOO A 15H30 A 19HOO")).toBe("09:00 a 14:00 y 15:30 a 19:00");
    expect(prettyHours("09H00 - 19H00")).toBe("09:00 a 19:00");
    expect(prettyHours("NO LABORA")).toBe("");
    expect(prettyHours("N/A")).toBe("");
    // Todas las agencias con retiro tienen un horario de lunes a viernes legible.
    const re = /^\d\d:\d\d a \d\d:\d\d( y \d\d:\d\d a \d\d:\d\d)*$/;
    const conRetiro = directorio().filter((x) => x.entregaEnOficina);
    expect(conRetiro.filter((x) => !re.test(prettyHours(x.horario)))).toEqual([]);
  });

  it("omite teléfono o mapa si faltan, y usa el registro si la agencia ya no existe", () => {
    expect(prettyPhone("0")).toBe("");
    expect(prettyPhone("03-3732000 EXT 3305")).toBe("03-3732000 ext. 3305");
    const vieja = agencyBlockFromRegistro("QUITO_INEXISTENTE---NORTE---AV. AMAZONAS Y COLON");
    expect(vieja).toBe("🏢 *Servientrega Quito Inexistente*\n📍 Av. Amazonas y Colon, Norte");
    expect(agencyBlockFromRegistro("")).toBe("");
  });

  it("da los datos por separado para la lista «En agencia»", () => {
    const a = directorio().find((x) => x.nombre === "AMBATO_CASTILLO");
    if (!a) throw new Error("falta la agencia AMBATO_CASTILLO en el directorio");
    expect(agencyDetailsFromRegistro(a.registro)).toEqual({
      name: "Servientrega Ambato Castillo",
      address: "Cuenca 15-06 y Castillo, Centro, Ambato",
      hours: "lunes a viernes 09:00 a 13:00 y 14:00 a 18:00; sábados 09:00 a 13:00",
      phone: "03-3732000 ext. 3305",
      map: "https://maps.google.com/?q=-1.240756,-78.630987",
    });
    expect(
      agencyDetailsFromRegistro("QUITO_INEXISTENTE---NORTE---AV. AMAZONAS Y COLON"),
    ).toMatchObject({
      name: "Servientrega Quito Inexistente",
      hours: "",
      map: "",
    });
    expect(agencyDetailsFromRegistro("")).toBeNull();
  });
});
