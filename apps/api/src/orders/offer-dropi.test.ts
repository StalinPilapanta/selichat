import { describe, expect, it } from "vitest";
import { orderLine, quantityFor } from "./service.js";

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
