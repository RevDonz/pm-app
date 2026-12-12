"use client";

import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { cn } from "@/components/ui/cn";
import { niceMax } from "@/lib/burndownGeometry";
import { formatNumber } from "@/lib/number";
import { CHART_FOCUS, ChartTooltip, ReadoutLive, SeriesKey, useReadout } from "./readout";

export interface PlotSeries {
  name: string;
  /** In the readout: "5 dibuat". */
  unit: string;
  token: string;
}
export interface PlotGroup {
  key: string;
  /** Under the axis. */
  tick: string;
  /** Heads the readout: the whole name, the dates. */
  title: string;
  /** One per series; null: no number yet (a bucket still to come). */
  values: (number | null)[];
}

interface Props {
  /** Starts the accessible name. */
  label: string;
  groups: PlotGroup[];
  /** Two paired columns, and optionally a thin line. */
  series: [PlotSeries, PlotSeries] | [PlotSeries, PlotSeries, PlotSeries];
  /** A dashed line across the plot; its name and number stand in the legend. */
  reference?: { value: number; label: string };
  /** Under every column its name in two lines, rather than as many ticks as fit. */
  names?: boolean;
  height: number;
}

const TOP = 18;
/** The narrowest a group gets: two 2 px columns, a gap, air. More groups than fit scroll sideways. */
const MIN_BAND = 8;
const MAX_BAR = 24;
const TICK_GAP = 56;
/** The least a number that is not 0 shows of itself. */
const MIN_COLUMN = 2;
/** Velocity's six cycles. */
const MAX_CAPPED = 6;
const FALLBACK_WIDTH = 560;
const CHAR = 7;

/** A column with a 4 px rounded top, square on the baseline. */
function column(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** Paired columns per group from a zero baseline, on one y axis (Dibuat vs selesai, Velocity). */
export function ColumnPlot({ label, groups, series, reference, names = false, height }: Props) {
  const outer = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const [scrolled, setScrolled] = useState(0);
  useLayoutEffect(() => {
    const el = outer.current!;
    const read = () => el.clientWidth > 0 && setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = groups.length;
  const { max, step } = niceMax(Math.max(reference?.value ?? 0, ...groups.flatMap((g) => g.values.map((v) => v ?? 0))));
  const ticks = Array.from({ length: max / step + 1 }, (_, i) => i * step);
  const left = formatNumber(max).length * CHAR + 10;
  const bottom = names ? 38 : 22;
  const plotH = height - TOP - bottom;
  const view = Math.max(width - left, 40);
  const band = Math.max(MIN_BAND, view / n);
  const plotW = Math.round(band * n);
  const y = (v: number) => Math.round((TOP + plotH - (v / max) * plotH) * 10) / 10;
  const mid = (i: number) => Math.round((i + 0.5) * band * 10) / 10;
  const gap = band < 14 ? 1 : 2;
  const bar = Math.max(2, Math.min(MAX_BAR, Math.floor((band * 0.72 - gap) / 2)));
  // Values stand on the columns only where they are few, every one of them fits and no line runs through them
  // (Velocity): more is noise, and the readout and the table have them.
  const widest = Math.max(...groups.flatMap((g) => g.values.slice(0, 2).map((v) => formatNumber(v ?? 0).length)));
  const capped = names && n <= MAX_CAPPED && bar >= 12 && widest * 6.5 <= bar + gap;

  const line = series[2] ? groups.flatMap((g, i) => (g.values[2] === null ? [] : [{ x: mid(i), v: g.values[2]! }])) : [];
  // Drawn only where there is something: along the axis its halo would hide the feet of the columns.
  const linePath = line
    .slice(1)
    .map((p, i) => {
      const from = line[i];
      if (!from.v && !p.v) return "";
      const joined = i > 0 && (line[i - 1].v || from.v);
      return `${joined ? "" : `M${from.x},${y(from.v)}`}L${p.x},${y(p.v)}`;
    })
    .join("");
  const tickEvery = Math.max(1, Math.ceil(TICK_GAP / band));
  const lastKnown = groups.reduce((acc, g, i) => (g.values.some((v) => v !== null) ? i : acc), 0);
  const { at, pick, leave, focusProps } = useReadout(n, lastKnown);

  // The latest groups first; then wherever the reader scrolled.
  useLayoutEffect(() => {
    const el = scroller.current!;
    el.scrollLeft = el.scrollWidth;
    setScrolled(el.scrollLeft);
  }, [plotW, view]);
  // Keep the group being read in view. Its neighbours come along, so there is something to walk to.
  useLayoutEffect(() => {
    const el = scroller.current!;
    if (at === null || plotW <= view) return;
    const x = (at + 0.5) * band;
    if (x < el.scrollLeft + 24) el.scrollLeft = x - 24;
    else if (x > el.scrollLeft + view - 24) el.scrollLeft = x - view + 24;
  }, [at, band, plotW, view]);

  const onPointer = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    pick(Math.min(n - 1, Math.max(0, Math.floor((e.clientX - box.left) / band))));
  };
  const group = at === null ? null : groups[at];
  const unknown = group?.values.every((v) => v === null);
  const text = group ? `${group.title}: ${unknown ? "belum ada data" : series.map((s, i) => `${formatNumber(group.values[i] ?? 0)} ${s.unit}`).join(", ")}` : "";

  return (
    <div className="flex flex-col gap-2">
      <ul data-legend="" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text">
        {series.map((s, i) => (
          <li key={s.name} className="inline-flex items-center gap-1.5">
            <SeriesKey mark={i === 2 ? "line" : "bar"} token={s.token} />
            {s.name}
          </li>
        ))}
        {reference && (
          <li className="inline-flex items-center gap-1.5">
            <SeriesKey mark="dash" token="var(--muted)" />
            {reference.label}
          </li>
        )}
      </ul>
      <div ref={outer} data-chart-height={height} className="relative" style={{ height }}>
        <svg aria-hidden="true" width={left} height={height} className="absolute left-0 top-0" fontSize={12} fontFamily="inherit">
          {ticks.map((t) => (
            <text key={t} data-y-tick="" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end" fill="var(--muted)" className="tabular-nums">
              {formatNumber(t)}
            </text>
          ))}
        </svg>
        <div
          ref={scroller}
          role="group"
          aria-label={`${label} Tekan panah kiri atau kanan untuk membaca satu per satu.`}
          {...focusProps}
          onScroll={(e) => setScrolled(e.currentTarget.scrollLeft)}
          className={cn("absolute inset-y-0 right-0 overflow-y-hidden overflow-x-auto overscroll-x-contain [scrollbar-color:var(--border-strong)_transparent] [scrollbar-width:thin]", CHART_FOCUS)}
          style={{ left }}
        >
          <svg
            aria-hidden="true"
            data-plot=""
            width={plotW}
            height={height}
            className="block select-none"
            fontSize={12}
            fontFamily="inherit"
            onPointerDown={onPointer}
            onPointerMove={onPointer}
            onPointerLeave={(e) => leave(e.pointerType)}
          >
            {at !== null && <rect x={at * band} y={TOP} width={band} height={plotH} fill="var(--surface-muted)" />}
            {ticks.map((t) => (
              <line key={t} x1={0} x2={plotW} y1={y(t)} y2={y(t)} stroke="var(--chart-grid)" strokeWidth={1} />
            ))}
            {groups.map((g, i) =>
              [0, 1].map((s) => {
                const v = g.values[s];
                if (!v) return null;
                const x = s === 0 ? mid(i) - gap / 2 - bar : mid(i) + gap / 2;
                const h = Math.max(MIN_COLUMN, y(0) - y(v));
                return <path key={`${g.key}-${s}`} data-series={s} d={column(x, y(0) - h, bar, h)} fill={series[s]!.token} />;
              }),
            )}
            {reference && (
              <line data-reference="" x1={0} x2={plotW} y1={y(reference.value)} y2={y(reference.value)} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="6 4" />
            )}
            {linePath && (
              <>
                <path d={linePath} fill="none" stroke="var(--surface)" strokeWidth={4} strokeLinejoin="round" />
                <path data-series={2} d={linePath} fill="none" stroke={series[2]!.token} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              </>
            )}
            {line.length === 1 && line[0].v > 0 && <circle data-series={2} cx={line[0].x} cy={y(line[0].v)} r={4} fill={series[2]!.token} stroke="var(--surface)" strokeWidth={2} />}
            {capped &&
              groups.map((g, i) =>
                [0, 1].map((s) =>
                  g.values[s] === null ? null : (
                    <text
                      key={`${g.key}-${s}`}
                      x={mid(i) + (s === 0 ? -1 : 1) * ((bar + gap) / 2)}
                      y={y(g.values[s]!) - 5}
                      textAnchor="middle"
                      fontSize={11}
                      fontWeight={600}
                      fill="var(--text)"
                      stroke="var(--surface)"
                      strokeWidth={3}
                      paintOrder="stroke"
                    >
                      {formatNumber(g.values[s]!)}
                    </text>
                  ),
                ),
              )}
            {!names &&
              groups.map((g, i) => {
                if (i % tickEvery) return null;
                const half = (g.tick.length * CHAR) / 2;
                const x = Math.min(Math.max(mid(i), half), Math.max(plotW - half, half));
                // Pushed back from the right edge it would touch the one before it.
                if (i > 0 && mid(i) - x > 8) return null;
                return (
                  <text key={g.key} x={x} y={height - 6} textAnchor="middle" fill="var(--muted)">
                    {g.tick}
                  </text>
                );
              })}
          </svg>
          {names && (
            <div aria-hidden className="pointer-events-none absolute left-0 flex text-center text-[11px] leading-4 text-muted" style={{ top: height - bottom + 4, width: plotW }}>
              {/* A word that does not fit ends in "…" on its own line; it is never broken in two. */}
              {groups.map((g) => (
                <span key={g.key} className="line-clamp-2 text-ellipsis px-0.5" style={{ width: band }}>
                  {g.tick}
                </span>
              ))}
            </div>
          )}
        </div>
        {group && at !== null && (
          <ChartTooltip
            x={left + mid(at) - scrolled}
            width={width}
            title={group.title}
            lines={unknown ? [{ value: "", label: "Belum ada data" }] : series.map((s, i) => ({ value: formatNumber(group.values[i] ?? 0), label: s.unit, mark: i === 2 ? ("line" as const) : ("bar" as const), token: s.token }))}
          />
        )}
        <ReadoutLive text={text} />
      </div>
      {plotW > view + 1 && <p className="text-xs text-muted">Geser untuk melihat seluruh rentang.</p>}
    </div>
  );
}
