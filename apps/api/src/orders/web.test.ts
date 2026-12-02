import { describe, expect, it } from "vitest";
import { webOrderSchema } from "./web.js";

/** Pedidos tal como los manda la tienda web (tiendanaturevita, ORDER_WEBHOOK_URL). */
const STORE_PAYLOADS = [
  {
    codigo: "NV-1001",
    producto: "Drenaje Linfático",
    frascos: 1,
    dropiProductId: "176256",
    total: 29.0,
    envio: 4.0,
    regalo: false,
    entrega: "agencia",
    nombre: "Prueba",
    apellido: "Tienda",
    celular: "0991112233",
    provincia: "PICHINCHA",
    ciudad: "QUITO",
    agencia: "QUITO_ASUNCION---CENTRO---ASUNCION OE3-51",
    direccion: "",
    referencia: "",
    notas: "",
  },
  {
    codigo: "NV-1002",
    producto: "Drenaje Linfático",
    frascos: 3,
    dropiProductId: "187262",
    total: 40.0,
    envio: 0,
    regalo: true,
    entrega: "domicilio",
    nombre: "Ana",
    apellido: "Perez",
    celular: "0987776655",
    provincia: "PICHINCHA",
    ciudad: "QUITO",
    agencia: null,
    direccion: "Av. Amazonas y Colon N24",
    referencia: "edificio azul",
    notas: "",
  },
  {
    codigo: "NV-1003",
    producto: "Drenaje Linfático",
    frascos: 2,
    dropiProductId: "187256",
    total: 35.0,
    envio: 0,
    regalo: true,
    entrega: "agencia",
    nombre: "Luis",
    apellido: "Mora",
    celular: "0975554433",
    provincia: "GUAYAS",
    ciudad: "GUAYAQUIL",
    agencia: "AGENCIA SERVIENTREGA AGENCIA ALBORADA---GUAYAQUIL---",
    direccion: "",
    referencia: "",
    notas: "Agencia escrita a mano: confirmar",
  },
];

describe("pedido de la tienda web", () => {
  it("acepta los pedidos que manda la tienda (agencia, domicilio y agencia escrita a mano)", () => {
    for (const p of STORE_PAYLOADS) expect(webOrderSchema.safeParse(p).success).toBe(true);
  });

  it("conserva el ID de Dropi del combo y el total con envío", () => {
    const one = webOrderSchema.parse(STORE_PAYLOADS[0]);
    expect(one).toMatchObject({
      dropiProductId: "176256",
      total: 29,
      envio: 4,
      entrega: "agencia",
    });
    expect(one.agencia).toContain("---");
  });

  it("rechaza un ID de Dropi que no es numérico o una entrega desconocida", () => {
    const base = STORE_PAYLOADS[0];
    expect(webOrderSchema.safeParse({ ...base, dropiProductId: "abc" }).success).toBe(false);
    expect(webOrderSchema.safeParse({ ...base, entrega: "dron" }).success).toBe(false);
  });
});
