// Small horizontal bar charts for the tool cards, drawn with Tailwind (no chart library).
// Each chart is one image for screen readers (role="img" with a text label); the exact values stay in a table below it.
import { Fragment, type ReactNode } from "react";
import { barScale } from "@/app/lib/chart-scale";

export type BarRow = {
  key: string;
  label: string;
  value: number | null; // null: no bar, the value text says why
  valueText: string;
  marker?: number | null; // reference value drawn as a tick, e.g. the all-occupations average
  approximate?: boolean; // drawn lighter, e.g. values measured from a figure
};

const pct = (v: number) => `${v}%`;

export function BarChart({ title, rows, label, note }: { title?: string; rows: BarRow[]; label: string; note?: ReactNode }) {
  const scale = barScale(rows.flatMap((r) => [r.value, r.marker]).filter((v): v is number => typeof v === "number"));
  return (
    <figure className="space-y-1.5">
      {title ? <div className="text-xs font-medium">{title}</div> : null}
      <div role="img" aria-label={label} className="grid grid-cols-[minmax(6rem,12rem)_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs">
        {rows.map((r) => {
          const bar = r.value === null ? null : scale.bar(r.value);
          const negative = r.value !== null && r.value < 0;
          return (
            <Fragment key={r.key}>
              <span className="min-w-0 break-words leading-tight text-zinc-700 dark:text-zinc-300">{r.label}</span>
              <span className="relative h-3.5">
                <span aria-hidden className="absolute inset-y-[-3px] w-px bg-zinc-400 dark:bg-zinc-500" style={{ left: pct(scale.zero) }} />
                {bar ? (
                  <span
                    aria-hidden
                    className={`absolute inset-y-0 rounded-sm ${negative ? "bg-rose-500 dark:bg-rose-400" : "bg-sky-600 dark:bg-sky-400"} ${r.approximate ? "opacity-55" : ""}`}
                    style={{ left: pct(bar.left), width: pct(bar.width), minWidth: bar.width > 0 ? 2 : 0 }}
                  />
                ) : null}
                {typeof r.marker === "number" ? (
                  <span aria-hidden className="absolute inset-y-[-3px] w-0.5 -translate-x-1/2 bg-zinc-900 dark:bg-zinc-50" style={{ left: pct(scale.at(r.marker)) }} />
                ) : null}
              </span>
              <span className="text-right tabular-nums text-zinc-800 dark:text-zinc-200">{r.valueText}</span>
            </Fragment>
          );
        })}
      </div>
      {note ? <figcaption className="text-xs text-zinc-600 dark:text-zinc-400">{note}</figcaption> : null}
    </figure>
  );
}

// Legend swatch for the marker tick in BarChart.
export function MarkerKey() {
  return <span aria-hidden className="mr-1 inline-block h-3 w-0.5 translate-y-0.5 bg-zinc-900 dark:bg-zinc-50" />;
}

// One stacked bar: skills on the rise found in the résumé vs. not found.
export function RisingSkillsBar({ present, missing }: { present: number; missing: number }) {
  const total = present + missing;
  if (total === 0) return null;
  const found = barScale([total]).bar(present).width;
  const label = `Skills on the rise: ${present} of ${total} found in the résumé, ${missing} not found.`;
  return (
    <figure className="space-y-1">
      <div role="img" aria-label={label} className="flex h-3 gap-0.5">
        {present > 0 ? <span className="rounded-sm bg-emerald-600 dark:bg-emerald-400" style={{ width: pct(found) }} /> : null}
        {missing > 0 ? <span className="flex-1 rounded-sm bg-amber-400 dark:bg-amber-500" /> : null}
      </div>
      <figcaption className="flex flex-wrap gap-x-3 text-xs text-zinc-600 dark:text-zinc-400">
        <span>
          <span aria-hidden className="mr-1 inline-block size-2.5 rounded-sm bg-emerald-600 dark:bg-emerald-400" />
          {present} of the {total} skills on the rise found in the résumé
        </span>
        <span>
          <span aria-hidden className="mr-1 inline-block size-2.5 rounded-sm bg-amber-400 dark:bg-amber-500" />
          {missing} not found
        </span>
      </figcaption>
    </figure>
  );
}

// The exact values behind a chart, collapsed by default.
export function ExactValues({ children }: { children: ReactNode }) {
  return (
    <details className="text-xs">
      <summary className="cursor-pointer select-none text-zinc-600 dark:text-zinc-400">Exact values (table)</summary>
      <div className="mt-1 overflow-x-auto">{children}</div>
    </details>
  );
}
