"use client";
import { Radar } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AddonPitch } from "@/components/AddonOffer";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

type Item = {
  productId: string;
  name: string;
  imageUrl: string;
  categories: string[];
  cost: number | null;
  suggestedPrice: number | null;
  margin: number | null;
  stock: number | null;
  sold: number;
  daysSelling: number;
  days: number;
  perDay: number;
};
type Data = {
  country: string;
  mcp: boolean;
  status: { first: string | null; last: string | null; days: number; products: number };
  items: Item[];
};

const PERIODS = [1, 7, 15, 30];
const usd = (v: number | null) => (v == null ? "—" : `$${v.toFixed(2)}`);

export default function Page() {
  const [days, setDays] = useState(7);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(() => {
    const p = new URLSearchParams({ days: String(days) });
    if (q.trim()) p.set("q", q.trim());
    if (category) p.set("category", category);
    setBusy(true);
    api<Data>(`/api/spy/products?${p}`)
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }, [days, q, category]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  async function refresh() {
    try {
      await api("/api/spy/refresh", { method: "POST" });
      setNotice("Leyendo el catálogo de Dropi. Tarda unos minutos; vuelve a cargar luego.");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const categories = [...new Set(data?.items.flatMap((i) => i.categories) ?? [])].sort();
  const s = data?.status;

  return (
    <>
      <PageHeader
        icon={Radar}
        title="Espía de productos"
        description="Lo que más se vende en Dropi, estimado por lo que baja el stock de cada producto día a día."
        actions={
          <button type="button" className="btn-secondary" onClick={refresh}>
            Actualizar hoy
          </button>
        }
      />
      <AddonPitch addon="espia" />
      <ErrorText>{error}</ErrorText>
      {notice && <div className="card mb-3 text-sm">{notice}</div>}
      {data && !data.mcp && (
        <div className="card mb-3 text-sm text-zinc-500">
          Para leer el catálogo conecta Dropi con tu cuenta (no con token) en Integraciones → Dropi.
        </div>
      )}
      {s && (
        <p className="mb-3 text-sm text-zinc-500">
          {s.days
            ? `${s.products.toLocaleString()} productos de Dropi ${data?.country} · ${s.days} días medidos (${s.first} a ${s.last}).`
            : "Aún no hay fotos del catálogo: la primera se toma hoy."}{" "}
          {s.days > 0 && s.days < 3 && "Las ventas se ven a partir del segundo o tercer día."}
        </p>
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {PERIODS.map((d) => (
          <button
            key={d}
            type="button"
            className={d === days ? "btn" : "btn-ghost"}
            onClick={() => setDays(d)}
          >
            {d === 1 ? "Ayer" : `${d} días`}
          </button>
        ))}
        <input
          className="input max-w-xs"
          placeholder="Buscar por nombre o ID…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          className="input max-w-xs"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">Todas las categorías</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        {busy && <span className="text-sm text-zinc-400">Cargando…</span>}
      </div>
      {data && data.items.length === 0 && s && s.days > 1 && (
        <div className="card text-sm text-zinc-500">No hay ventas registradas con ese filtro.</div>
      )}
      {data && data.items.length > 0 && (
        <div className="card overflow-x-auto p-0">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="p-3">#</th>
                <th className="p-3">Producto</th>
                <th className="p-3 text-right">Vendidas</th>
                <th className="p-3 text-right">Por día</th>
                <th className="p-3 text-right">Días con ventas</th>
                <th className="p-3 text-right">Costo</th>
                <th className="p-3 text-right">Sugerido</th>
                <th className="p-3 text-right">Margen</th>
                <th className="p-3 text-right">Stock</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((i, k) => (
                <tr key={i.productId} className="border-t border-zinc-100 dark:border-zinc-800">
                  <td className="p-3 text-zinc-400">{k + 1}</td>
                  <td className="p-3">
                    <div className="flex items-center gap-3">
                      {i.imageUrl ? (
                        // biome-ignore lint/performance/noImgElement: imagen externa de Dropi
                        <img src={i.imageUrl} alt="" className="size-10 rounded object-cover" />
                      ) : (
                        <div className="size-10 rounded bg-zinc-100 dark:bg-zinc-800" />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium">{i.name}</div>
                        <div className="text-xs text-zinc-400">
                          Dropi #{i.productId}
                          {i.categories.length ? ` · ${i.categories.slice(0, 2).join(", ")}` : ""}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="p-3 text-right font-semibold">{i.sold}</td>
                  <td className="p-3 text-right">{i.perDay}</td>
                  <td className="p-3 text-right">
                    {i.daysSelling}/{i.days}
                  </td>
                  <td className="p-3 text-right">{usd(i.cost)}</td>
                  <td className="p-3 text-right">{usd(i.suggestedPrice)}</td>
                  <td className="p-3 text-right">{usd(i.margin)}</td>
                  <td className="p-3 text-right">{i.stock ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-4 text-xs text-zinc-400">
        Son estimaciones: una baja de stock puede ser una venta de cualquier tienda o un ajuste del
        proveedor. Para venderlo, búscalo por su ID en{" "}
        <Link href="/panel/catalogo/importar" className="underline">
          Importar de Dropi
        </Link>
        .
      </p>
    </>
  );
}
