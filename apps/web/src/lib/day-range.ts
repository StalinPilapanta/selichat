"use client";
/**
 * Rango de fechas elegido en una pantalla (Inicio, Pedidos…): un atajo («Hoy» sigue siendo
 * hoy mañana) o días fijos. Se recuerda en este equipo; un rango propio también puede venir
 * en la dirección (?desde=AAAA-MM-DD&hasta=AAAA-MM-DD). «Hoy» es el de la tienda (API).
 */
import { useCallback, useEffect, useState } from "react";
import {
  type DayRange,
  isDay,
  presetRange,
  RANGE_PRESETS,
  type RangePreset,
} from "@/components/DateRangePicker";
import { api } from "@/lib/api";

type Choice = { preset: RangePreset } | DayRange;

function initialChoice(key: string, fallback: RangePreset): Choice {
  try {
    const q = new URLSearchParams(window.location.search);
    const desde = q.get("desde");
    const hasta = q.get("hasta") ?? desde;
    if (isDay(desde) && isDay(hasta)) return { from: desde, to: hasta };
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as Choice | null;
    if (saved && "preset" in saved && saved.preset in RANGE_PRESETS) return saved;
    if (saved && "from" in saved && isDay(saved.from) && isDay(saved.to)) return saved;
  } catch {}
  return { preset: fallback };
}

export function useDayRange(key: string, fallback: RangePreset) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [today, setToday] = useState<string | null>(null);

  useEffect(() => {
    setChoice(initialChoice(key, fallback));
    let alive = true;
    const load = () =>
      api<{ today: string }>("/api/today")
        .then((r) => {
          if (alive) setToday(r.today);
        })
        .catch(() => {
          // Sin respuesta: el día del navegador (casi siempre el mismo de la tienda).
          if (alive) setToday((t) => t ?? new Date().toLocaleDateString("en-CA"));
        });
    load();
    // Pasada la medianoche, «Hoy» cambia de día.
    const t = setInterval(load, 10 * 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [key, fallback]);

  const range: DayRange | null =
    !choice || !today ? null : "preset" in choice ? presetRange(choice.preset, today) : choice;

  const setRange = useCallback(
    (r: DayRange, preset: RangePreset | null) => {
      const next: Choice = preset ? { preset } : r;
      setChoice(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
        const url = new URL(window.location.href);
        url.searchParams.delete("desde");
        url.searchParams.delete("hasta");
        if (!preset) {
          url.searchParams.set("desde", r.from);
          url.searchParams.set("hasta", r.to);
        }
        window.history.replaceState(window.history.state, "", url);
      } catch {}
    },
    [key],
  );

  return { range, today, setRange };
}
