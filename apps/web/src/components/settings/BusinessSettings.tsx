"use client";
/**
 * Configuración → Tipo de negocio. Decide los primeros pasos del inicio y el modo de inventario
 * (dropshipping usa Dropi; tienda y restaurante, stock propio).
 */
import { BUSINESS_INFO, BUSINESS_TYPES, type BusinessType } from "@chatea/shared";
import { Briefcase } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorText } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useStoreMode } from "@/lib/store-mode";

export function BusinessSettings({ canEdit }: { canEdit: boolean }) {
  const { reload } = useStoreMode();
  const [type, setType] = useState<BusinessType | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ type: BusinessType }>("/api/business")
      .then((r) => setType(r.type))
      .catch((e) => setError(errorMessage(e)));
  }, []);

  async function choose(next: BusinessType) {
    if (next === type) return;
    setSaving(true);
    setError("");
    try {
      const r = await api<{ type: BusinessType }>("/api/business", {
        method: "PUT",
        body: { type: next },
      });
      setType(r.type);
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card mb-6">
      <div className="mb-4 flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
          <Briefcase className="size-5" />
        </span>
        <div>
          <h2 className="font-semibold">Tipo de negocio</h2>
          <p className="text-sm text-zinc-500">
            Ajusta los primeros pasos del inicio y cómo se manejan los pedidos.
          </p>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {BUSINESS_TYPES.map((t) => {
          const b = BUSINESS_INFO[t];
          const on = type === t;
          return (
            <button
              key={t}
              type="button"
              disabled={!canEdit || !b.available || saving || type === null}
              aria-pressed={on}
              onClick={() => choose(t)}
              className={`flex items-start gap-3 rounded-xl border p-3 text-left disabled:cursor-not-allowed ${
                on
                  ? "border-brand-600 bg-brand-50 dark:bg-brand-950/30"
                  : "border-zinc-200 hover:border-zinc-400 dark:border-zinc-800"
              } ${!b.available ? "opacity-50" : ""}`}
            >
              <span className="text-xl leading-none" aria-hidden>
                {b.emoji}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium">
                  {b.label}
                  {!b.available && (
                    <span className="ml-2 rounded-full bg-zinc-200 px-2 py-0.5 text-xs font-normal dark:bg-zinc-800">
                      Próximamente
                    </span>
                  )}
                </span>
                <span className="block text-xs text-zinc-500">{b.description}</span>
              </span>
            </button>
          );
        })}
      </div>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}
