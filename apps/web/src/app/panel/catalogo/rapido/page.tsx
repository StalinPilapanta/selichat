"use client";
/**
 * Modo rápido: crear un producto con lo mínimo (nombre, precio y fotos, o el texto que se
 * tenga). La IA completa descripción, mensaje inicial, preguntas frecuentes, ofertas y el guion
 * de ventas; la persona revisa el resumen y guarda. El editor completo sigue disponible para
 * ajustar cualquier detalle después.
 */
import { ImagePlus, Sparkles, Trash2, Zap } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { emptyProduct, type ProductForm, toBody } from "@/components/catalog/ProductEditor";
import { ErrorText, PageHeader } from "@/components/ui";
import { api, errorMessage, uploadFile } from "@/lib/api";
import { useStoreMode } from "@/lib/store-mode";

type Draft = {
  name: string;
  description: string;
  price: string;
  offers: { quantity: number; totalPrice: string; label: string }[];
  faqs: { question: string; answer: string }[];
  initialMessage: string;
  entryQuestion: string;
  sections: Record<string, string>;
  variables: Record<string, string>;
};

const MAX_PHOTOS = 4;
const cleanPrice = (v: string) => v.replace(",", ".").replace(/[^\d.]/g, "");

export default function Page() {
  const router = useRouter();
  const { own } = useStoreMode();
  const [currency, setCurrency] = useState("USD");
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [dropiId, setDropiId] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Activar el guion generado (si no, queda como borrador en la pestaña Prompt). */
  const [publish, setPublish] = useState(true);
  const [busy, setBusy] = useState<"" | "fotos" | "ia" | "guardar">("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ currency: string } | null>("/api/settings")
      .then((s) => setCurrency(s?.currency ?? "USD"))
      .catch(() => {});
  }, []);

  async function addPhotos(files: FileList | null) {
    if (!files?.length) return;
    setBusy("fotos");
    setError("");
    try {
      const added: string[] = [];
      for (const f of Array.from(files).slice(0, MAX_PHOTOS - photos.length)) {
        const r = await uploadFile(f);
        if (r.kind === "image") added.push(r.url);
      }
      setPhotos((p) => [...p, ...added]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  const priceOk = Number(cleanPrice(price)) > 0;
  const ready = name.trim().length >= 2 && priceOk;
  // La IA necesita de dónde sacar la información: fotos o algo de texto.
  const canGenerate = ready && (photos.length > 0 || text.trim().length >= 20);

  async function generate() {
    setBusy("ia");
    setError("");
    try {
      const source = [
        `Producto: ${name.trim()}`,
        `Precio unitario: ${cleanPrice(price)} ${currency}`,
        text.trim() && `Información del producto:\n${text.trim()}`,
      ]
        .filter(Boolean)
        .join("\n");
      setDraft(
        await api<Draft>("/api/ai/generate-product", {
          method: "POST",
          body: { source, ...(photos.length ? { uploadedUrls: photos } : {}) },
        }),
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  }

  /** Guarda el producto (con lo que generó la IA, si hay) y abre su ficha. */
  async function save() {
    setBusy("guardar");
    setError("");
    try {
      const form: ProductForm = {
        ...emptyProduct(currency),
        // El nombre y el precio que escribió la persona mandan sobre lo que proponga la IA.
        name: name.trim(),
        price: cleanPrice(price),
        dropiProductId: dropiId.trim(),
        imageUrl: photos[0] ?? "",
        media: photos.map((url) => ({
          kind: "image" as const,
          url,
          usage: "inicial" as const,
          caption: "",
        })),
        description: draft?.description ?? text.trim(),
        initialMessage: draft?.initialMessage ?? "",
        entryQuestion: draft?.entryQuestion ?? "",
        faqs: draft?.faqs ?? [],
        offers: (draft?.offers ?? [])
          .filter((o) => o.totalPrice)
          .map((o) => ({ ...o, featured: false, freeShipping: false })),
      };
      const p = await api<{ id: string }>("/api/products", { method: "POST", body: toBody(form) });
      if (draft)
        await api("/api/prompts", {
          method: "POST",
          body: {
            scope: "product",
            productId: p.id,
            mode: "guiado",
            content: "",
            sections: draft.sections,
            variables: draft.variables,
            note: "Generado con IA (modo rápido)",
            publish,
          },
        });
      router.replace(`/panel/catalogo/${p.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy("");
    }
  }

  return (
    <>
      <div className="mb-2 text-sm">
        <Link href="/panel/catalogo" className="text-zinc-500 hover:underline">
          ← Catálogo
        </Link>
      </div>
      <PageHeader
        icon={Zap}
        title="Crear producto rápido"
        description="Escribe el nombre y el precio, sube unas fotos y la IA arma el resto. Después puedes ajustar cualquier detalle."
      />

      <div className="card space-y-4">
        <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
          <label className="block">
            <span className="label">Nombre del producto</span>
            <input
              className="input"
              placeholder="Ej. Crema hidratante de aloe 250 ml"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="block">
            <span className="label">Precio ({currency})</span>
            <input
              className="input"
              inputMode="decimal"
              placeholder="27.99"
              value={price}
              onChange={(e) => setPrice(cleanPrice(e.target.value))}
            />
          </label>
        </div>

        {/* Dropshipping: el ID de Dropi va al inicio (sin él no se puede subir el pedido). */}
        {!own && (
          <label className="block">
            <span className="label">ID del producto en Dropi</span>
            <input
              className="input sm:max-w-xs"
              inputMode="numeric"
              placeholder="Ej. 148700"
              value={dropiId}
              onChange={(e) => setDropiId(e.target.value.replace(/\D/g, ""))}
            />
            <span className="mt-1 block text-xs text-zinc-500">
              ¿No lo sabes?{" "}
              <Link href="/panel/catalogo/nuevo?ia=1" className="underline">
                Búscalo e impórtalo desde Dropi
              </Link>
              . Puedes dejarlo vacío y ponerlo después.
            </span>
          </label>
        )}

        <div>
          <span className="label">Fotos (hasta {MAX_PHOTOS})</span>
          <div className="flex flex-wrap gap-2">
            {photos.map((url) => (
              <div key={url} className="relative">
                {/* biome-ignore lint/performance/noImgElement: foto subida a la tienda */}
                <img src={url} alt="" className="size-24 rounded-xl object-cover" />
                <button
                  type="button"
                  aria-label="Quitar foto"
                  className="absolute -top-1.5 -right-1.5 grid size-6 place-items-center rounded-full bg-zinc-900 text-white"
                  onClick={() => setPhotos((p) => p.filter((x) => x !== url))}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
            {photos.length < MAX_PHOTOS && (
              <label className="grid size-24 cursor-pointer place-items-center rounded-xl border border-dashed border-zinc-300 text-xs text-zinc-500 hover:border-brand-500 dark:border-zinc-700">
                <span className="grid place-items-center gap-1">
                  <ImagePlus className="size-5" />
                  {busy === "fotos" ? "Subiendo…" : "Agregar"}
                </span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  className="sr-only"
                  disabled={busy !== ""}
                  onChange={(e) => {
                    addPhotos(e.target.files);
                    e.target.value = "";
                  }}
                />
              </label>
            )}
          </div>
          <p className="mt-1 text-xs text-zinc-500">
            Incluye una foto del empaque o la etiqueta: la IA lee lo que dice (ingredientes,
            beneficios, modo de uso).
          </p>
        </div>

        <label className="block">
          <span className="label">Lo que sepas del producto (opcional)</span>
          <textarea
            className="input"
            rows={4}
            placeholder="Pega la descripción que tengas (de Marketplace, del proveedor…), para qué sirve, ofertas como «2 por $38», tiempo de entrega, garantía…"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>

        <ErrorText>{error}</ErrorText>
        {!draft && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn"
              disabled={busy !== "" || !canGenerate}
              onClick={generate}
            >
              <Sparkles className="size-4" />
              {busy === "ia"
                ? "La IA está armando el producto… (hasta un minuto)"
                : "Completar con IA"}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={busy !== "" || !ready}
              onClick={save}
            >
              {busy === "guardar" ? "Guardando…" : "Guardar sin IA"}
            </button>
            {ready && !canGenerate && (
              <span className="text-xs text-zinc-500">
                Para usar la IA sube al menos una foto o escribe algo del producto.
              </span>
            )}
          </div>
        )}
      </div>

      {draft && (
        <div className="card mt-4 space-y-4">
          <div>
            <h2 className="font-semibold">Revisa lo que armó la IA</h2>
            <p className="text-sm text-zinc-500">
              Si algo no está bien, guárdalo igual y corrígelo en la ficha del producto.
            </p>
          </div>
          <Block title="Descripción">{draft.description}</Block>
          <Block title="Primer mensaje al cliente">
            {[draft.initialMessage, draft.entryQuestion].filter(Boolean).join("\n\n")}
          </Block>
          {draft.offers.filter((o) => o.totalPrice).length > 0 && (
            <Block title="Ofertas">
              {draft.offers
                .filter((o) => o.totalPrice)
                .map(
                  (o) =>
                    `${o.quantity} por ${o.totalPrice} ${currency}${o.label ? ` — ${o.label}` : ""}`,
                )
                .join("\n")}
            </Block>
          )}
          {draft.faqs.length > 0 && (
            <div>
              <div className="label">Preguntas frecuentes ({draft.faqs.length})</div>
              <ul className="space-y-2 text-sm">
                {draft.faqs.map((f) => (
                  <li key={f.question}>
                    <span className="font-medium">{f.question}</span>
                    <span className="block text-zinc-600 dark:text-zinc-400">{f.answer}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={publish}
              onChange={(e) => setPublish(e.target.checked)}
            />
            <span>
              Activar el guion de ventas que armó la IA
              <span className="block text-xs text-zinc-500">
                Si lo desmarcas queda como borrador en la pestaña «Prompt» del producto.
              </span>
            </span>
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn" disabled={busy !== ""} onClick={save}>
              {busy === "guardar" ? "Guardando…" : "Guardar producto"}
            </button>
            <button type="button" className="btn-ghost" disabled={busy !== ""} onClick={generate}>
              {busy === "ia" ? "Generando…" : "Volver a generar"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Block({ title, children }: { title: string; children: string }) {
  if (!children.trim()) return null;
  return (
    <div>
      <div className="label">{title}</div>
      <p className="whitespace-pre-wrap rounded-xl bg-zinc-50 px-3 py-2 text-sm dark:bg-zinc-900">
        {children}
      </p>
    </div>
  );
}
