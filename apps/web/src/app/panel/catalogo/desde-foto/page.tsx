"use client";
/**
 * Catálogo desde fotos o PDF: la tienda sube su lista de precios, catálogo o menú, la IA lee
 * los productos y la persona los revisa (nombre, precio, cuáles crear) antes de guardarlos.
 */
import { FileText, ImagePlus, ScanText, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage, uploadFile } from "@/lib/api";

type Extracted = {
  name: string;
  description: string;
  price: string;
  offers: { quantity: number; totalPrice: string; label: string }[];
  imageUrl: string | null;
};
type Row = Extracted & { key: number; pick: boolean; exists: boolean };
type Upload = { url: string; kind: string; name: string };

const MAX_FILES = 6;
const cleanPrice = (v: string) => v.replace(",", ".").replace(/[^\d.]/g, "");
const validPrice = (v: string) => /^\d{1,10}(\.\d{1,2})?$/.test(v);
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export default function Page() {
  const [currency, setCurrency] = useState("USD");
  const [existing, setExisting] = useState<Set<string>>(new Set());
  const [files, setFiles] = useState<Upload[]>([]);
  const [notes, setNotes] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState<"" | "subir" | "leer" | "crear">("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState(0);

  useEffect(() => {
    api<{ currency: string } | null>("/api/settings")
      .then((s) => setCurrency(s?.currency ?? "USD"))
      .catch(() => {});
    api<{ name: string }[]>("/api/products")
      .then((list) => setExisting(new Set(list.map((p) => norm(p.name)))))
      .catch(() => {});
  }, []);

  async function addFiles(list: FileList | null) {
    if (!list?.length) return;
    setBusy("subir");
    setError("");
    try {
      const added: Upload[] = [];
      for (const f of Array.from(list).slice(0, MAX_FILES - files.length)) {
        const r = await uploadFile(f);
        if (r.kind === "image" || r.url.endsWith(".pdf")) added.push({ ...r, name: f.name });
      }
      setFiles((p) => [...p, ...added]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  async function read() {
    setBusy("leer");
    setError("");
    setCreated(0);
    try {
      const r = await api<{ products: Extracted[] }>("/api/ai/extract-catalog", {
        method: "POST",
        body: { files: files.map((f) => f.url), notes, currency },
      });
      setRows(
        r.products.map((p, i) => {
          const exists = existing.has(norm(p.name));
          return { ...p, key: i, exists, pick: !exists };
        }),
      );
      if (!r.products.length) setError("La IA no encontró productos en esos archivos.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const picked = useMemo(() => rows?.filter((r) => r.pick) ?? [], [rows]);
  const missing = picked.filter((r) => !r.name.trim() || !validPrice(r.price)).length;

  async function create() {
    setBusy("crear");
    setError("");
    try {
      const r = await api<{ created: number }>("/api/products/bulk", {
        method: "POST",
        body: {
          products: picked.map((p) => ({
            name: p.name.trim(),
            description: p.description,
            price: p.price,
            currency,
            imageUrl: p.imageUrl,
            offers: p.offers,
          })),
        },
      });
      setCreated(r.created);
      setExisting((s) => new Set([...s, ...picked.map((p) => norm(p.name))]));
      setRows(
        (list) => list?.map((x) => (x.pick ? { ...x, pick: false, exists: true } : x)) ?? null,
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const edit = (key: number, patch: Partial<Row>) =>
    setRows((list) => list?.map((x) => (x.key === key ? { ...x, ...patch } : x)) ?? null);

  return (
    <>
      <div className="mb-2 text-sm">
        <Link href="/panel/catalogo" className="text-zinc-500 hover:underline">
          ← Catálogo
        </Link>
      </div>
      <PageHeader
        icon={ScanText}
        title="Catálogo desde foto o PDF"
        description="Sube tu lista de precios, catálogo o menú. La IA lee los productos y tú revisas cuáles crear."
      />

      <div className="card space-y-4">
        <div>
          <span className="label">Fotos o PDF (hasta {MAX_FILES})</span>
          <div className="flex flex-wrap gap-2">
            {files.map((f) => (
              <div key={f.url} className="relative">
                {f.kind === "image" ? (
                  // biome-ignore lint/performance/noImgElement: archivo subido a la tienda
                  <img src={f.url} alt="" className="size-24 rounded-xl object-cover" />
                ) : (
                  <div className="grid size-24 place-items-center rounded-xl bg-zinc-100 p-2 text-center text-xs dark:bg-zinc-800">
                    <span className="grid place-items-center gap-1">
                      <FileText className="size-5" />
                      <span className="line-clamp-2 break-all">{f.name}</span>
                    </span>
                  </div>
                )}
                <button
                  type="button"
                  aria-label="Quitar archivo"
                  className="absolute -top-1.5 -right-1.5 grid size-6 place-items-center rounded-full bg-zinc-900 text-white"
                  onClick={() => setFiles((p) => p.filter((x) => x.url !== f.url))}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
            {files.length < MAX_FILES && (
              <label className="grid size-24 cursor-pointer place-items-center rounded-xl border border-dashed border-zinc-300 text-xs text-zinc-500 hover:border-brand-500 dark:border-zinc-700">
                <span className="grid place-items-center gap-1">
                  <ImagePlus className="size-5" />
                  {busy === "subir" ? "Subiendo…" : "Agregar"}
                </span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,application/pdf"
                  multiple
                  className="sr-only"
                  disabled={busy !== ""}
                  onChange={(e) => {
                    addFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
              </label>
            )}
          </div>
          <p className="mt-1 text-xs text-zinc-500">
            Fotos hasta 5 MB y PDF hasta 16 MB. Si subes una foto de un solo producto, se usa como
            su imagen.
          </p>
        </div>

        <label className="block">
          <span className="label">Indicaciones (opcional)</span>
          <textarea
            className="input"
            rows={2}
            placeholder="Ej.: solo la sección de cremas; los precios son al por menor; ignora los productos agotados."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>

        <ErrorText>{error}</ErrorText>
        <button
          type="button"
          className="btn"
          disabled={!files.length || busy !== ""}
          onClick={read}
        >
          <ScanText className="size-4" />
          {busy === "leer" ? "Leyendo el catálogo… (hasta 1 minuto)" : "Leer productos con IA"}
        </button>
      </div>

      {rows && rows.length > 0 && (
        <div className="card mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">
              {rows.length} productos encontrados · {picked.length} marcados
            </h2>
            <div className="flex gap-2 text-sm">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setRows((l) => l?.map((x) => ({ ...x, pick: !x.exists })) ?? null)}
              >
                Marcar nuevos
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setRows((l) => l?.map((x) => ({ ...x, pick: false })) ?? null)}
              >
                Desmarcar todo
              </button>
            </div>
          </div>
          <p className="text-xs text-zinc-500">
            Revisa nombre y precio: la IA puede leer mal un número. Los que ya están en tu catálogo
            vienen desmarcados.
          </p>

          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {rows.map((r) => {
              const badPrice = r.pick && !validPrice(r.price);
              return (
                <li key={r.key} className="flex gap-3 py-3">
                  <input
                    type="checkbox"
                    className="mt-2.5 size-4"
                    aria-label={`Crear ${r.name}`}
                    checked={r.pick}
                    onChange={(e) => edit(r.key, { pick: e.target.checked })}
                  />
                  {r.imageUrl ? (
                    // biome-ignore lint/performance/noImgElement: archivo subido a la tienda
                    <img src={r.imageUrl} alt="" className="size-12 rounded-lg object-cover" />
                  ) : (
                    <div className="size-12 shrink-0 rounded-lg bg-zinc-100 dark:bg-zinc-800" />
                  )}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="grid gap-2 sm:grid-cols-[1fr_8rem]">
                      <input
                        className="input"
                        aria-label="Nombre"
                        value={r.name}
                        onChange={(e) => edit(r.key, { name: e.target.value })}
                      />
                      <input
                        className={`input ${badPrice ? "border-red-500" : ""}`}
                        aria-label={`Precio (${currency})`}
                        inputMode="decimal"
                        placeholder={`Precio ${currency}`}
                        value={r.price}
                        onChange={(e) => edit(r.key, { price: cleanPrice(e.target.value) })}
                      />
                    </div>
                    {r.description && (
                      <p className="line-clamp-2 text-xs text-zinc-500">{r.description}</p>
                    )}
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {r.exists && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                          Ya está en tu catálogo
                        </span>
                      )}
                      {badPrice && (
                        <span className="rounded-full bg-red-100 px-2 py-0.5 text-red-700 dark:bg-red-900/40 dark:text-red-300">
                          Falta el precio
                        </span>
                      )}
                      {r.offers.map((o) => (
                        <span
                          key={o.quantity}
                          className="rounded-full bg-zinc-100 px-2 py-0.5 dark:bg-zinc-800"
                        >
                          {o.quantity} por {o.totalPrice} {currency}
                        </span>
                      ))}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>

          {created > 0 && (
            <p className="text-sm text-emerald-700">
              Listo: se crearon {created} productos.{" "}
              <Link href="/panel/catalogo" className="underline">
                Ver el catálogo
              </Link>
              . Abre cada uno para completar su prompt de ventas.
            </p>
          )}
          <button
            type="button"
            className="btn"
            disabled={!picked.length || missing > 0 || busy !== ""}
            onClick={create}
          >
            {busy === "crear"
              ? "Creando…"
              : missing > 0
                ? `Completa ${missing} ${missing === 1 ? "precio o nombre" : "precios o nombres"}`
                : `Crear ${picked.length} ${picked.length === 1 ? "producto" : "productos"}`}
          </button>
        </div>
      )}
    </>
  );
}
