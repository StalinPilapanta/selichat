"use client";
/**
 * Selector de rango de fechas con atajos (Hoy, Ayer, Últimos 7 días…) y calendario.
 * Trabaja con días "AAAA-MM-DD" de la tienda (sin horas ni zona horaria): «hoy» lo da la
 * API, así que no depende del reloj ni de la zona del navegador. Los días futuros no se
 * pueden elegir.
 */
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export type DayRange = { from: string; to: string };

export const RANGE_PRESETS = {
  hoy: "Hoy",
  ayer: "Ayer",
  "7d": "Últimos 7 días",
  "14d": "Últimos 14 días",
  "30d": "Últimos 30 días",
  mes: "Este mes",
  "mes-anterior": "El mes anterior",
} as const;
export type RangePreset = keyof typeof RANGE_PRESETS;

const DAY = 86400_000;
const toMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => fromMs(toMs(d) + n * DAY);
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const addMonths = (d: string, n: number) => {
  const x = new Date(toMs(monthStart(d)));
  x.setUTCMonth(x.getUTCMonth() + n);
  return fromMs(x.getTime());
};
export const isDay = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(toMs(v));

/** Rango de un atajo, contado desde «hoy» de la tienda. */
export function presetRange(p: RangePreset, today: string): DayRange {
  switch (p) {
    case "hoy":
      return { from: today, to: today };
    case "ayer": {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case "7d":
      return { from: addDays(today, -6), to: today };
    case "14d":
      return { from: addDays(today, -13), to: today };
    case "30d":
      return { from: addDays(today, -29), to: today };
    case "mes":
      return { from: monthStart(today), to: today };
    case "mes-anterior":
      return { from: addMonths(today, -1), to: addDays(monthStart(today), -1) };
  }
}

/** El atajo que corresponde a ese rango (para marcarlo), o null si es personalizado. */
export function matchPreset(r: DayRange, today: string): RangePreset | null {
  for (const p of Object.keys(RANGE_PRESETS) as RangePreset[]) {
    const x = presetRange(p, today);
    if (x.from === r.from && x.to === r.to) return p;
  }
  return null;
}

/** 10/12/2026 */
export const dayLabel = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

const MONTHS = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];
const WEEK = ["Lu", "Ma", "Mi", "Ju", "Vi", "Sá", "Do"];

function Month({
  month,
  today,
  from,
  to,
  hover,
  onPick,
  onHover,
}: {
  month: string;
  today: string;
  from: string;
  to: string;
  hover: string | null;
  onPick: (d: string) => void;
  onHover: (d: string | null) => void;
}) {
  const first = new Date(toMs(month));
  // Lunes = 0 … domingo = 6.
  const lead = (first.getUTCDay() + 6) % 7;
  const next = addMonths(month, 1);
  const days: { key: string; day: string | null }[] = Array.from({ length: lead }, (_, i) => ({
    key: `${month}-x${i}`,
    day: null,
  }));
  for (let d = month; d < next; d = addDays(d, 1)) days.push({ key: d, day: d });
  // Mientras se elige el segundo día, el tramo se ve hasta donde está el mouse.
  const [a, b] = hover && from === to && hover > from ? [from, hover] : [from, to];

  return (
    <div className="w-[15.5rem]">
      <div className="mb-2 text-center text-sm font-semibold">
        {MONTHS[first.getUTCMonth()]} {first.getUTCFullYear()}
      </div>
      <div className="grid grid-cols-7 text-center text-[11px] font-medium text-zinc-500">
        {WEEK.map((w) => (
          <div key={w} className="py-1">
            {w}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-y-0.5 text-center text-sm">
        {days.map(({ key, day: d }) => {
          if (!d) return <div key={key} />;
          const future = d > today;
          const edge = d === a || d === b;
          const inside = d > a && d < b;
          return (
            <button
              key={key}
              type="button"
              disabled={future}
              onClick={() => onPick(d)}
              onMouseEnter={() => onHover(d)}
              aria-label={dayLabel(d)}
              aria-pressed={edge || inside}
              className={[
                "h-8 rounded-lg tabular-nums transition-colors",
                future
                  ? "cursor-not-allowed text-zinc-300 line-through dark:text-zinc-700"
                  : edge
                    ? "bg-brand-600 font-semibold text-brand-ink"
                    : inside
                      ? "rounded-none bg-brand-50 text-brand-800 dark:bg-brand-950 dark:text-brand-200"
                      : "hover:bg-zinc-100 dark:hover:bg-zinc-800",
                d === today && !edge ? "font-semibold text-brand-700 dark:text-brand-400" : "",
              ].join(" ")}
            >
              {Number(d.slice(8))}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function DateRangePicker({
  value,
  today,
  onChange,
}: {
  value: DayRange;
  /** Hoy en la tienda (AAAA-MM-DD). */
  today: string;
  /** preset = el atajo elegido (para recordarlo como «Hoy» y no como una fecha fija). */
  onChange: (r: DayRange, preset: RangePreset | null) => void;
}) {
  const [open, setOpen] = useState(false);
  // Primer día ya elegido, esperando el segundo.
  const [anchor, setAnchor] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  // Mes de la derecha; en pantallas anchas a la izquierda va el anterior.
  const [view, setView] = useState(() => monthStart(value.to));
  const box = useRef<HTMLDivElement>(null);
  const preset = matchPreset(value, today);

  const toggle = () => {
    if (!open) {
      setView(monthStart(value.to));
      setAnchor(null);
      setHover(null);
    }
    setOpen(!open);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pickPreset = (p: RangePreset) => {
    onChange(presetRange(p, today), p);
    setOpen(false);
  };
  const pickDay = (d: string) => {
    if (!anchor) {
      setAnchor(d);
      return;
    }
    const r = anchor <= d ? { from: anchor, to: d } : { from: d, to: anchor };
    onChange(r, matchPreset(r, today));
    setOpen(false);
  };

  const shown = anchor ? { from: anchor, to: anchor } : value;
  const canNext = addMonths(view, 1) <= monthStart(today);
  const months = [addMonths(view, -1), view];

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        className="btn-ghost"
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <CalendarDays />
        <span>{preset ? RANGE_PRESETS[preset] : "Personalizado"}</span>
        <span className="hidden font-normal text-zinc-500 sm:inline">
          {value.from === value.to
            ? dayLabel(value.from)
            : `${dayLabel(value.from)} – ${dayLabel(value.to)}`}
        </span>
        <ChevronDown className="text-zinc-400" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Elegir fechas"
          className="absolute left-0 z-30 mt-2 flex md:right-0 md:left-auto max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl sm:flex-row dark:border-zinc-800 dark:bg-zinc-900"
        >
          <ul className="flex shrink-0 flex-wrap gap-1 border-b border-zinc-200 p-2 sm:w-44 sm:flex-col sm:flex-nowrap sm:border-r sm:border-b-0 dark:border-zinc-800">
            {(Object.keys(RANGE_PRESETS) as RangePreset[]).map((p) => (
              <li key={p}>
                <button
                  type="button"
                  onClick={() => pickPreset(p)}
                  className={`w-full rounded-lg px-3 py-1.5 text-left text-sm ${
                    preset === p && !anchor
                      ? "bg-brand-600 font-semibold text-brand-ink"
                      : "hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  }`}
                >
                  {RANGE_PRESETS[p]}
                </button>
              </li>
            ))}
            <li>
              <span
                className={`block rounded-lg px-3 py-1.5 text-sm ${
                  !preset || anchor
                    ? "bg-brand-50 font-semibold text-brand-800 dark:bg-brand-950 dark:text-brand-200"
                    : "text-zinc-500"
                }`}
              >
                Personalizado
              </span>
            </li>
          </ul>

          <div className="p-3">
            <div className="mb-1 flex items-center justify-between">
              <button
                type="button"
                className="btn-quiet btn-icon btn-sm"
                aria-label="Mes anterior"
                onClick={() => setView((v) => addMonths(v, -1))}
              >
                <ChevronLeft />
              </button>
              <p className="text-xs text-zinc-500">
                {anchor ? "Ahora toca el último día" : "Toca el primer día y luego el último"}
              </p>
              <button
                type="button"
                className="btn-quiet btn-icon btn-sm"
                aria-label="Mes siguiente"
                disabled={!canNext}
                onClick={() => setView((v) => addMonths(v, 1))}
              >
                <ChevronRight />
              </button>
            </div>
            <div className="flex gap-4">
              {months.map((m, i) => (
                <div key={m} className={i === 0 ? "hidden md:block" : ""}>
                  <Month
                    month={m}
                    today={today}
                    from={shown.from}
                    to={shown.to}
                    hover={anchor ? hover : null}
                    onPick={pickDay}
                    onHover={setHover}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
