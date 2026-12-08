import { productInputSchema } from "@chatea/shared";
import { describe, expect, it } from "vitest";
import { dropiProducts, orderLine, quantityFor } from "./service.js";

type P = Parameters<typeof orderLine>[0];
const offer = (quantity: number, totalPrice: string, dropiProductId: string | null) =>
  ({
    quantity,
    totalPrice,
    label: "",
    featured: false,
    freeShipping: false,
    dropiProductId,
  }) as P["offers"][number];

const drenaje = {
  id: "p1",
  name: "Drenaje linfático",
  price: "25.00",
  dropiProductId: "1001",
  variants: [],
  offers: [offer(1, "25.00", null), offer(2, "35.00", "2002"), offer(3, "40.00", "3003")],
} as unknown as P;

describe("ofertas con su propio ID de Dropi (combos)", () => {
  it("1 unidad usa el ID del producto", () => {
    const { line, total } = orderLine(drenaje, 1);
    expect(total).toBe(25);
    expect(line).toMatchObject({ dropiProductId: "1001", quantity: 1, unitPrice: "25.00" });
    expect(line.dropiQuantity).toBeUndefined();
  });

  it("el combo de 3 sube 1 unidad de su ID al precio total", () => {
    const { line, total } = orderLine(drenaje, 3);
    expect(total).toBe(40);
    expect(line).toMatchObject({
      dropiProductId: "3003",
      dropiVariationId: null,
      quantity: 3,
      dropiQuantity: 1,
      dropiPrice: "40.00",
    });
  });

  it("una cantidad sin oferta usa el ID del producto por la cantidad", () => {
    const { line } = orderLine(drenaje, 4);
    expect(line).toMatchObject({ dropiProductId: "1001", quantity: 4, unitPrice: "25.00" });
  });
});

describe("cantidad anotada por la IA", () => {
  it.each([
    ["2 unidades - oferta $35", 2],
    ["oferta de $35", 2],
    ["la de 40", 3],
    ["3 por 40", 3],
    ["tres", 3],
    ["", 1],
    ["5", 5],
  ])("«%s» → %i", (text, q) => {
    expect(quantityFor(drenaje, text)).toBe(q);
  });
});

describe("recargo de entrega a domicilio (por oferta)", () => {
  const conRecargo = {
    ...drenaje,
    offers: [{ ...offer(1, "25.00", null), homeDeliveryFee: "4.00" }, offer(2, "35.00", "2002")],
  } as unknown as P;

  it("a domicilio se suma el recargo de la oferta (y al precio que recibe Dropi)", () => {
    const { line, total } = orderLine(conRecargo, 1, undefined, true);
    expect(total).toBe(29);
    expect(line.unitPrice).toBe("29.00");
  });

  it("en agencia no se suma", () => {
    expect(orderLine(conRecargo, 1, undefined, false).total).toBe(25);
  });

  it("una oferta sin recargo no cambia a domicilio", () => {
    const { line, total } = orderLine(conRecargo, 2, undefined, true);
    expect(total).toBe(35);
    expect(line.dropiPrice).toBe("35.00");
  });
});

describe("ofertas compuestas (varios productos de Dropi)", () => {
  // Drenaje 30 ml: 2x1 con su combo; 4 frascos = paquete de 3 (196169) + 1 suelto (193483).
  const drenaje30 = {
    id: "p30",
    name: "Drenaje 30 ml",
    price: "27.99",
    dropiProductId: "193483",
    variants: [],
    offers: [
      offer(2, "27.99", "186883"),
      {
        ...offer(4, "37.99", "196169"),
        dropiExtras: [
          { dropiProductId: "193483", dropiVariationId: null, quantity: 1, price: "10" },
        ],
      },
    ],
  } as unknown as P;
  // Mega Red: 2 frascos del ID del producto + Té Chino como obsequio declarado a $8.
  const megaRed = {
    id: "pm",
    name: "Mega Red",
    price: "27.99",
    dropiProductId: "148700",
    variants: [],
    offers: [
      {
        ...offer(2, "38.00", null),
        dropiExtras: [{ dropiProductId: "115343", quantity: 1, price: "8.00" }],
      },
    ],
  } as unknown as P;

  it("combo + adicional: el combo se lleva el resto del total", () => {
    const { line, total } = orderLine(drenaje30, 4);
    expect(total).toBe(37.99);
    expect(line).toMatchObject({
      dropiProductId: "196169",
      dropiQuantity: 1,
      dropiPrice: "27.99",
    });
    expect(dropiProducts([line])).toEqual([
      { id: 196169, price: 27.99, quantity: 1 },
      { id: 193483, price: 10, quantity: 1 },
    ]);
  });

  it("sin combo: la cantidad del producto reparte el resto y el obsequio va aparte", () => {
    const { line, total } = orderLine(megaRed, 2);
    expect(total).toBe(38);
    expect(line).toMatchObject({
      dropiProductId: "148700",
      dropiQuantity: 2,
      dropiPrice: "15.00",
    });
    const products = dropiProducts([line]);
    expect(products).toEqual([
      { id: 148700, price: 15, quantity: 2 },
      { id: 115343, price: 8, quantity: 1 },
    ]);
    // En Dropi el pedido suma lo mismo que paga el cliente.
    expect(products.reduce((s, p) => s + p.price * p.quantity, 0)).toBe(38);
  });

  it("si la oferta repite el ID del producto, sube la cantidad real y no 1 unidad", () => {
    const mismoId = {
      ...megaRed,
      offers: [
        offer(1, "27.99", null),
        {
          ...offer(2, "39.00", "148700"),
          dropiExtras: [{ dropiProductId: "115343", quantity: 1, price: "8.00" }],
        },
      ],
    } as unknown as P;
    const { line, total } = orderLine(mismoId, 2);
    expect(total).toBe(39);
    expect(dropiProducts([line])).toEqual([
      { id: 148700, price: 15.5, quantity: 2 },
      { id: 115343, price: 8, quantity: 1 },
    ]);
  });

  it("«1 promo 2x39» toma la oferta de 2 por su precio", () => {
    const conUnidad = {
      ...megaRed,
      offers: [offer(1, "27.99", null), offer(2, "39.00", null)],
    } as unknown as P;
    expect(quantityFor(conUnidad, "1 promo 2x39")).toBe(2);
    expect(quantityFor(conUnidad, "la de 39 con obsequio")).toBe(2);
    expect(quantityFor(conUnidad, "1")).toBe(1);
    expect(quantityFor(conUnidad, "2")).toBe(2);
  });

  it("a domicilio el recargo va a la línea principal", () => {
    const conRecargo = {
      ...megaRed,
      offers: [{ ...megaRed.offers[0], homeDeliveryFee: "4.00" }],
    } as unknown as P;
    const { line, total } = orderLine(conRecargo, 2, undefined, true);
    expect(total).toBe(42);
    expect(line.dropiPrice).toBe("17.00");
    expect(line.dropiExtras).toEqual([
      { dropiProductId: "115343", dropiVariationId: null, quantity: 1, price: "8.00" },
    ]);
  });

  it("una oferta sin adicionales no cambia", () => {
    const { line } = orderLine(drenaje30, 2);
    expect(line.dropiExtras).toBeUndefined();
    expect(dropiProducts([line])).toEqual([{ id: 186883, price: 27.99, quantity: 1 }]);
  });

  it("el catálogo rechaza adicionales que se comen todo el total", () => {
    const base = { name: "X", price: "10", currency: "USD" };
    const ok = productInputSchema.safeParse({
      ...base,
      offers: [
        {
          quantity: 4,
          totalPrice: "37.99",
          dropiExtras: [{ dropiProductId: "193483", quantity: 1, price: "10" }],
        },
      ],
    });
    expect(ok.success).toBe(true);
    const bad = productInputSchema.safeParse({
      ...base,
      offers: [
        {
          quantity: 4,
          totalPrice: "20",
          dropiExtras: [{ dropiProductId: "193483", quantity: 2, price: "10" }],
        },
      ],
    });
    expect(bad.success).toBe(false);
    const badId = productInputSchema.safeParse({
      ...base,
      offers: [
        {
          quantity: 1,
          totalPrice: "20",
          dropiExtras: [{ dropiProductId: "abc", quantity: 1, price: "1" }],
        },
      ],
    });
    expect(badId.success).toBe(false);
  });
});
