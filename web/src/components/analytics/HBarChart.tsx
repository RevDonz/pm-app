"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import { MUTED_CATEGORY_OPACITY } from "@/lib/categoryColor";
import type { BarRow } from "@/lib/analytics";
import { formatNumber } from "@/lib/number";
import { ChartCard, type ChartCardProps } from "./ChartCard";
import { CHART_FOCUS, ChartTooltip, ReadoutLive, useReadout } from "./readout";

const ROW = 28;

/**
 * A value per name, as horizontal bars from a common zero: the name (cut off when long; whole in the readout
 * and the table), the bar, its value at the tip. Colour carries nothing the name does not say. The box of the
 * readout shows only when it adds something to that: the points, or a name that is cut off. HTML rather than
 * SVG: the names are text of any length.
 */
export function HBarChart({ rows, unit, ...card }: Omit<ChartCardProps, "children"> & { rows: BarRow[]; /** "task terbuka": what a value counts. */ unit: string }) {
  return (
    <ChartCard {...card}>
      <Bars rows={rows} unit={unit} title={card.title} summary={card.summary} />
    </ChartCard>
  );
}

function Bars({ rows, unit, title, summary }: { rows: BarRow[]; unit: string; title: string; summary: string }) {
  const { at, pick, leave, focusProps } = useReadout(rows.length, 0);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    if (at === null || !box.current) return;
    setWidth(box.current.clientWidth);
    const name = box.current.querySelectorAll("[data-bar-name]")[at];
    setCut(!!name && name.scrollWidth > name.clientWidth);
  }, [at]);
  const max = Math.max(1, ...rows.map((r) => r.value));
  const name = (r: BarRow) => (r.rest ? `${r.label} (${formatNumber(r.rest)})` : r.label);
  const row = at === null ? null : rows[at];
  const text = row ? `${name(row)}: ${formatNumber(row.value)} ${unit}${row.detail ? `, ${row.detail}` : ""}` : "";
  return (
    <div
      ref={box}
      role="group"
      aria-label={`Grafik ${title}. ${summary} Tekan panah kiri atau kanan untuk membaca per baris.`}
      {...focusProps}
      onPointerLeave={(e) => leave(e.pointerType)}
      className={cn("relative", CHART_FOCUS)}
    >
      <ul className="flex flex-col">
        {rows.map((r, i) => (
          <li
            key={r.key}
            onPointerDown={() => pick(i)}
            onPointerMove={() => pick(i)}
            style={{ height: ROW }}
            className={cn("grid grid-cols-[minmax(9rem,2fr)_minmax(0,3fr)] items-center gap-3 rounded-[4px] text-sm", i === at && "bg-surface-muted")}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              {r.dot && <span aria-hidden className="size-2.5 shrink-0 rounded-full ring-1 ring-inset ring-black/10 [[data-theme=dark]_&]:ring-white/20" style={{ backgroundColor: r.dot }} />}
              <span data-bar-name="" className="truncate">
                {name(r)}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5">
              {/* 3.5rem: the longest bar leaves room for its value. Zero draws nothing. */}
              {r.value > 0 && (
                <span
                  aria-hidden
                  data-bar=""
                  className={cn("h-4 min-w-0.5 shrink-0 rounded-r-[4px]", r.hatched && "cat-hatch")}
                  style={{
                    width: `calc((100% - 3.5rem) * ${r.value / max})`,
                    ...(r.hatched ? {} : { backgroundColor: r.token ?? "var(--chart-1)" }),
                    ...(r.muted ? { opacity: MUTED_CATEGORY_OPACITY } : {}),
                  }}
                />
              )}
              <span data-bar-value="" className="font-semibold tabular-nums">
                {formatNumber(r.value)}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {row && at !== null && (cut || row.detail) && (
        <ChartTooltip x={width * 0.6} y={at * ROW} width={width} title={name(row)} lines={[{ value: formatNumber(row.value), label: unit }, ...(row.detail ? [{ value: "", label: row.detail }] : [])]} />
      )}
      <ReadoutLive text={text} />
    </div>
  );
}
