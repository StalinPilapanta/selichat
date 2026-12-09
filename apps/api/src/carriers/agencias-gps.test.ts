import type { CheckoutState } from "@chatea/shared";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { runAgentTurn, type TurnIO } from "../agent/engine.js";
import { lastLocation, toModelMessages } from "../agent/format.js";
import { cercanasAPunto, directorio, Geocoder } from "./agencias-geo.js";
import { agenciesByReference, findAgenciesNear, resolveAgency } from "./servientrega.js";

// Una agencia real de Quito con retiro y coordenadas: el punto GPS cae a ~100 m de ella.
const ref = directorio().find(
  (a) => a.ciudad === "QUITO" && a.entregaEnOficina && a.lat != null && a.lon != null,
);
if (!ref) throw new Error("el directorio no tiene agencias de Quito con coordenadas");
const cerca = { lat: (ref.lat as number) + 0.0009, lon: ref.lon as number };

describe("ubicación GPS → agencia Servientrega", () => {
  it("ordena por distancia las agencias con retiro más cercanas al punto", () => {
    const r = cercanasAPunto(cerca.lat, cerca.lon);
    expect(r.length).toBe(3);
    expect(r[0]?.nombre).toBe(ref.nombre);
    expect(r[0]?.distanciaKm).toBeLessThan(0.3);
    expect(r.every((a) => a.entregaEnOficina)).toBe(true);
    const d = r.map((a) => a.distanciaKm ?? 0);
    expect([...d].sort((a, b) => a - b)).toEqual(d);
  });

  it("en medio del mar no hay agencia cercana", () => {
    expect(cercanasAPunto(-2, -84)).toEqual([]);
    expect(findAgenciesNear(-2, -84).estado).toBe("sin_retiro");
  });

  it("la agencia ofrecida se puede elegir después con choose_agency", async () => {
    const r = findAgenciesNear(cerca.lat, cerca.lon);
    expect(r.estado).toBe("cercanas");
    expect(r.ciudad).toBe("QUITO");
    const first = r.agencias[0];
    if (!first) throw new Error("sin agencias");
    const chosen = await resolveAgency("http://nadie", first.registro, async () => {
      throw new Error("no debe consultar el servicio");
    });
    expect(chosen?.nombre).toBe(ref.nombre);
  });

  it("dirección aproximada del punto con la transversal más cercana, solo con coordenadas", async () => {
    const urls: string[] = [];
    const geo = new Geocoder(async (url) => {
      urls.push(String(url));
      if (String(url).includes("overpass"))
        return Response.json({
          elements: [
            {
              tags: { name: "Avenida Amazonas" },
              geometry: [{ lat: -0.18, lon: -78.48 }],
            },
            { tags: { name: "Whymper" }, geometry: [{ lat: -0.1805, lon: -78.4801 }] },
            { tags: { name: "Orellana" }, geometry: [{ lat: -0.185, lon: -78.48 }] },
          ],
        });
      return Response.json({
        address: {
          road: "Avenida Amazonas",
          house_number: "N34-120",
          suburb: "La Carolina",
          city: "Quito",
          state: "Pichincha",
        },
      });
    });
    const d = await geo.inverso(-0.18, -78.48);
    expect(d).toEqual({
      direccion: "Avenida Amazonas N34-120 y Whymper, La Carolina",
      calle: "Avenida Amazonas N34-120",
      transversal: "Whymper",
      barrio: "La Carolina",
      ciudad: "Quito",
      provincia: "Pichincha",
    });
    expect(urls[0]).toContain("/reverse?lat=-0.180000&lon=-78.480000");
  });
});

describe("ubicación GPS en la conversación", () => {
  const history = [
    { direction: "in", author: "cliente", type: "text", body: "Hola, lo quiero" },
    {
      direction: "in",
      author: "cliente",
      type: "location",
      body: "📍 Ubicación",
      data: { latitude: cerca.lat, longitude: cerca.lon, name: "", address: "" },
    },
  ];

  it("el modelo ve que llegó una ubicación y la última queda disponible", () => {
    const msgs = toModelMessages(history);
    expect(String(msgs[0]?.content)).toContain("[ubicación GPS del cliente]");
    expect(lastLocation(history)).toEqual({ lat: cerca.lat, lon: cerca.lon, place: "" });
    expect(lastLocation(history.slice(0, 1))).toBeNull();
  });

  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  /** Modelo que primero llama use_location y luego responde. */
  const modelCalling = (para: string) => {
    let n = 0;
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async (o) => {
        prompts.push(o.prompt);
        n++;
        if (n === 1)
          return {
            content: [
              {
                type: "tool-call" as const,
                toolCallId: "c1",
                toolName: "use_location",
                input: JSON.stringify({ para }),
              },
            ],
            finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
            usage,
            warnings: [],
          };
        return {
          content: [{ type: "text" as const, text: "¡Listo!" }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage,
          warnings: [],
        };
      },
    });
    return { model, prompts };
  };

  const turn = (io: Partial<TurnIO>, model: MockLanguageModelV4, agencyOnly = false) =>
    runAgentTurn({
      resolved: { model, temperature: 0, label: "mock" },
      prompt: { text: "Vendes un producto.", media: [] },
      hasProduct: true,
      agencyOnly,
      location: lastLocation(history),
      checkout: { nombre: "Ana" },
      context: { now: new Date(), timezone: "America/Guayaquil", customerName: "Ana", phone: "1" },
      messages: toModelMessages(history),
      io: {
        saveCheckout: async () => {},
        handoff: async () => {},
        selectProduct: async () => false,
        ...io,
      } as TurnIO,
    });

  it("domicilio: guarda el enlace del mapa y la dirección aproximada en el pedido", async () => {
    const saved: CheckoutState[] = [];
    const { model } = modelCalling("domicilio");
    const r = await turn(
      {
        saveCheckout: async (s) => {
          saved.push(s);
        },
        reverseGeocode: async () => ({
          direccion: "Avenida Amazonas, La Carolina",
          barrio: "La Carolina",
          ciudad: "Quito",
          provincia: "Pichincha",
        }),
      },
      model,
    );
    expect(r.calls.map((c) => c.name)).toContain("use_location");
    expect(r.state.direccion).toBe("Avenida Amazonas, La Carolina");
    expect(r.state.ciudad).toBe("Quito");
    expect(r.state.referencia).toBe(
      `Ubicación GPS: https://maps.google.com/?q=${cerca.lat.toFixed(6)},${cerca.lon.toFixed(6)}`,
    );
    expect(saved.length).toBe(1);
  });

  it("agencia: ofrece las más cercanas al punto con su distancia", async () => {
    const { model, prompts } = modelCalling("agencia");
    const r = await turn(
      {
        findAgencies: async () => {
          throw new Error("no debe buscar por texto");
        },
        chooseAgency: async () => null,
        agenciesNear: async (lat: number, lon: number) => findAgenciesNear(lat, lon),
      },
      model,
      true,
    );
    expect(r.calls.map((c) => c.name)).toEqual(["use_location"]);
    const toolResult = JSON.stringify(prompts[1]);
    expect(toolResult).toContain(ref.nombreCorto);
    expect(toolResult).toContain("distanciaKm");
    // Solo agencia: no se ofrece guardar el punto como domicilio.
    expect(JSON.stringify(prompts[0])).not.toContain('para=\\"domicilio\\"');
  });
});

describe("pedido manual: calles o referencia → agencia más cercana", () => {
  /** Mapa de prueba: cualquier consulta cae junto a la agencia de referencia. */
  const mapa = () => {
    const asked: string[] = [];
    const geo = new Geocoder(async (url) => {
      asked.push(new URL(String(url)).searchParams.get("q") ?? "");
      return Response.json({
        features: [
          {
            geometry: { coordinates: [cerca.lon, cerca.lat] },
            properties: { name: "Calle de prueba", type: "street" },
          },
        ],
      });
    });
    return { asked, geo };
  };

  it("un cruce de calles se ubica en el mapa y ordena las agencias por distancia", async () => {
    const { asked, geo } = mapa();
    const r = await agenciesByReference("QUITO", "García Moreno y Martínez Mera 469", geo);
    expect(asked).toEqual(["garcia moreno, QUITO", "martinez mera, QUITO"]);
    expect(r.punto).toBe("Calle de prueba y Calle de prueba");
    expect(r.agencias[0]?.nombre).toBe(ref.nombre);
    expect(r.agencias[0]?.distanciaKm).toBeLessThan(0.3);
    expect(r.agencias.every((a) => a.entregaEnOficina)).toBe(true);
  });

  it("una referencia sin pista («la salle») también se busca", async () => {
    const { asked, geo } = mapa();
    const r = await agenciesByReference("QUITO", "La Salle", geo);
    expect(asked).toEqual(["la salle, QUITO"]);
    expect(r.agencias[0]?.nombre).toBe(ref.nombre);
  });

  it("el nombre de una agencia no va al mapa, y sin mapa no hay cercanas", async () => {
    const { asked, geo } = mapa();
    const named = await agenciesByReference("AMBATO", "guachi grande", geo);
    expect(named.agencias.map((a) => a.nombre)).toEqual(["AMBATO_HUACHI GRANDE"]);
    expect(asked).toEqual([]);
    expect(await agenciesByReference("QUITO", "Amazonas y Naciones Unidas", null)).toEqual({
      punto: "",
      agencias: [],
    });
  });
});
