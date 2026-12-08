import { describe, expect, it } from "vitest";
import type { DropiCatalogProduct } from "../dropi/client.js";
import { localDay, readCatalog, salesFromSeries, soldBetween } from "./service.js";

describe("ventas estimadas por el stock", () => {
  it("cuenta lo que baja, no lo que sube", () => {
    expect(soldBetween(146, 140)).toBe(6);
    expect(soldBetween(140, 140)).toBe(0);
    expect(soldBetween(10, 500)).toBe(0); // reposición
  });

  it("una caída directa a 0 desde mucho stock es una pausa, no una venta", () => {
    expect(soldBetween(4500, 0)).toBe(0);
    expect(soldBetween(12, 0)).toBe(12);
  });

  it("suma la serie y cuenta los días con ventas", () => {
    const r = salesFromSeries([
      { day: "2026-12-01", stock: 100 },
      { day: "2026-12-02", stock: 90 },
      { day: "2026-12-03", stock: 300 },
      { day: "2026-12-04", stock: 280 },
      { day: "2026-12-05", stock: 280 },
    ]);
    expect(r).toEqual({ sold: 30, daysSelling: 2, days: 4 });
  });
});

describe("lectura del catálogo", () => {
  it("pagina de 100 en 100 hasta una página vacía y quita repetidos", async () => {
    const p = (id: string) => ({ id, name: `P${id}` }) as DropiCatalogProduct;
    const pages: Record<number, DropiCatalogProduct[]> = {
      0: [p("1"), p("2")],
      100: [p("2"), p("3")],
      200: [],
    };
    const calls: number[] = [];
    const list = await readCatalog(async (start) => {
      calls.push(start);
      return pages[start] ?? [];
    }, 0);
    expect(calls).toEqual([0, 100, 200]);
    expect(list.map((x) => x.id)).toEqual(["1", "2", "3"]);
  });
});

it("el día es el de Ecuador", () => {
  // 03:00 UTC del 9 = 22:00 del 8 en Guayaquil.
  expect(localDay(new Date("2026-12-09T03:00:00Z"))).toBe("2026-12-08");
});
