"use client";

import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { axisDate, burndownGeometry, sparseLabelStep, summaryText, tooltipText, type Burndown } from "@/lib/burndownGeometry";
import { metricUnit } from "@/lib/cycles";

/** Room around the plot: "Hari ini" above, the y values left, the line names right, the dates below. */
const M = { top: 28, right: 68, bottom: 26, left: 40 };
/** Gaps the labels keep (px). */
const X_LABEL_GAP = 40;
const END_LABEL_GAP = 15;
const FALLBACK_WIDTH = 640;
const TOOLTIP_HALF = 112;

export interface BurndownChartProps {
  data: Burndown;
  /** The index of today in data.days, -1 when today is not a day of the cycle. */
  todayIdx: number;
  /** Draw the "Hari ini" marker (a running cycle). */
  showToday: boolean;
  /** 200 on a phone (spec §5.7). */
  height: number;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

interface EndLabel {
  key: string;
  text: string;
  x: number;
  y: number;
  strong?: boolean;
}

/** Moves labels that sit at about the same x apart vertically, keeping their order. */
function spread(labels: EndLabel[], maxY: number): EndLabel[] {
  const out = labels.map((l) => ({ ...l })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < out.length; i++) {
    for (let j = 0; j < i; j++) {
      if (Math.abs(out[i].x - out[j].x) < 70 && out[i].y - out[j].y < END_LABEL_GAP) out[i].y = out[j].y + END_LABEL_GAP;
    }
  }
  // Pushed past the bottom: shift the whole stack up.
  const over = (out.at(-1)?.y ?? 0) - maxY;
  if (over > 0) for (const l of out) l.y -= over;
  return out;
}

/**
 * The burndown chart (spec §5.7): its own SVG, every colour through a token.
 * Ideal dashed 4 4 in the secondary text colour, total scope a thin solid
 * --border-strong line, remaining 2.5 px --accent; each line is named at its
 * end (no legend box), and a "Hari ini" marker stands on today. Focus it and
 * ←/→ (Home/End) move a day readout, which a pointer or a tap moves too; the
 * readout is also announced. The table (BurndownTable) carries every number.
 */
export function BurndownChart({ data, todayIdx, showToday, height }: BurndownChartProps) {
  const { ref, width } = useWidth();
  const plotW = Math.max(width - M.left - M.right, 40);
  const plotH = Math.max(height - M.top - M.bottom, 40);
  const g = useMemo(() => burndownGeometry(data.days, plotW, plotH), [data.days, plotW, plotH]);
  const [active, setActive] = useState<number | null>(null);
  const focused = useRef(false);
  const n = data.days.length;
  const lastKnown = g.points.reduce((acc, p, i) => (p.day.remaining !== null ? i : acc), -1);
  const start = todayIdx >= 0 ? todayIdx : lastKnown >= 0 ? lastKnown : 0;
  const knownCount = g.points.filter((p) => p.day.remaining !== null).length;

  const step = sparseLabelStep(n, plotW, X_LABEL_GAP);
  const xLabels = g.points.filter((_, i) => i % step === 0 || i === n - 1).filter((p, i, arr) => {
    // The last label is always there; the regular one before it gives way when they would touch.
    const next = arr[i + 1];
    return !next || next !== arr.at(-1) || arr.at(-1)!.x - p.x >= X_LABEL_GAP;
  });

  const ends: EndLabel[] = [];
  const lastIdeal = g.points.at(-1);
  if (lastIdeal) ends.push({ key: "ideal", text: "Ideal", x: plotW + 6, y: g.y(lastIdeal.day.ideal) });
  if (lastKnown >= 0 && g.todayX !== null) {
    const d = g.points[lastKnown].day;
    ends.push({ key: "scope", text: "Cakupan", x: g.todayX + 6, y: g.y(d.scope!) });
    ends.push({ key: "remaining", text: "Sisa", x: g.todayX + 6, y: g.y(d.remaining!), strong: true });
  }
  const labels = spread(ends, plotH);

  const at = active === null ? null : g.points[active];
  const text = at ? tooltipText(at.day, data.metric) : "";

  const pick = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const scale = box.width > 0 ? width / box.width : 1;
    const x = (e.clientX - box.left) * scale - M.left;
    let best = 0;
    for (let i = 1; i < g.points.length; i++) if (Math.abs(g.points[i].x - x) < Math.abs(g.points[best].x - x)) best = i;
    setActive(best);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = active ?? start;
    let next: number | null = cur;
    if (e.key === "ArrowRight") next = Math.min(cur + 1, n - 1);
    else if (e.key === "ArrowLeft") next = Math.max(cur - 1, 0);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else if (e.key === "Escape") next = null;
    else return;
    e.preventDefault();
    setActive(next);
  };

  const tipLeft = at ? Math.min(Math.max(M.left + at.x, TOOLTIP_HALF), Math.max(width - TOOLTIP_HALF, TOOLTIP_HALF)) : 0;
  const hit = at && at.day.remaining !== null;

  return (
    <div
      ref={ref}
      role="group"
      tabIndex={0}
      aria-label={`Grafik burndown. ${summaryText(data, todayIdx)}. Tekan panah kiri atau kanan untuk membaca per hari.`}
      onFocus={() => {
        focused.current = true;
        setActive((a) => a ?? start);
      }}
      onBlur={() => {
        focused.current = false;
        setActive(null);
      }}
      onKeyDown={onKey}
      className="relative w-full rounded-control outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      style={{ height }}
    >
      <svg
        aria-hidden="true"
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block touch-pan-y select-none overflow-visible"
        onPointerDown={pick}
        onPointerMove={pick}
        onPointerLeave={(e) => {
          // A finger lifting also "leaves": only a mouse moving away clears the readout (a tap keeps its day).
          if (e.pointerType === "mouse" && !focused.current) setActive(null);
        }}
      >
        <g transform={`translate(${M.left},${M.top})`} fontSize={12} fontFamily="inherit">
          {g.ticks.map((t) => (
            <g key={t}>
              <line x1={0} x2={plotW} y1={g.y(t)} y2={g.y(t)} stroke="var(--border)" strokeWidth={1} />
              <text x={-8} y={g.y(t)} dy="0.32em" textAnchor="end" fill="var(--muted)" className="tabular-nums">
                {t}
              </text>
            </g>
          ))}
          {/* The unit of the y values, above the axis. */}
          <text x={-8} y={-14} textAnchor="end" fill="var(--muted)">
            {metricUnit(data.metric)}
          </text>
          {xLabels.map((p) => {
            const i = g.points.indexOf(p);
            const first = i === 0 || p.day.date.slice(5, 7) !== g.points[Math.max(i - step, 0)].day.date.slice(5, 7);
            return (
              <text key={p.day.date} x={p.x} y={plotH + 18} textAnchor={n === 1 ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle"} fill="var(--muted)">
                {first ? axisDate(p.day.date) : Number(p.day.date.slice(8))}
              </text>
            );
          })}
          {showToday && g.todayX !== null && (
            <g>
              <line x1={g.todayX} x2={g.todayX} y1={-4} y2={plotH} stroke="var(--muted)" strokeWidth={1} strokeDasharray="2 3" />
              <text x={g.todayX} y={-14} textAnchor={g.todayX > plotW - 30 ? "end" : g.todayX < 30 ? "start" : "middle"} fill="var(--muted)" fontWeight={600}>
                Hari ini
              </text>
            </g>
          )}
          <path data-line="ideal" d={g.ideal} fill="none" stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="4 4" />
          <path data-line="scope" d={g.scope} fill="none" stroke="var(--border-strong)" strokeWidth={1} strokeLinejoin="round" />
          <path data-line="remaining" d={g.remaining} fill="none" stroke="var(--accent)" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
          {/* A series of one point draws no line: a dot shows it (a one-day cycle, or the first day). */}
          {n === 1 && <circle data-dot="ideal" cx={g.points[0].x} cy={g.y(g.points[0].day.ideal)} r={3} fill="var(--muted)" />}
          {knownCount === 1 && g.todayX !== null && (
            <circle data-dot="scope" cx={g.todayX} cy={g.y(g.points[lastKnown].day.scope!)} r={3} fill="var(--border-strong)" />
          )}
          {lastKnown >= 0 && g.todayX !== null && (
            <circle cx={g.todayX} cy={g.points[lastKnown].y} r={4} fill="var(--accent)" stroke="var(--surface)" strokeWidth={2} />
          )}
          {labels.map((l) => (
            <text
              key={l.key}
              x={l.x}
              y={l.y}
              dy="0.32em"
              fill={l.strong ? "var(--text)" : "var(--muted)"}
              fontWeight={l.strong ? 700 : 500}
              stroke="var(--surface)"
              strokeWidth={3}
              paintOrder="stroke"
            >
              {l.text}
            </text>
          ))}
          {at && (
            <g>
              <line x1={at.x} x2={at.x} y1={0} y2={plotH} stroke="var(--accent)" strokeOpacity={0.5} strokeWidth={1} />
              <circle cx={at.x} cy={at.y} r={hit ? 5 : 4} fill={hit ? "var(--accent)" : "var(--surface)"} stroke={hit ? "var(--surface)" : "var(--muted)"} strokeWidth={2} />
            </g>
          )}
        </g>
      </svg>
      {at && (
        <div
          data-chart-tooltip=""
          aria-hidden="true"
          className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-control border border-border bg-surface px-2.5 py-1 text-sm font-semibold text-text shadow-card"
          style={{ left: tipLeft }}
        >
          {text}
        </div>
      )}
      <p aria-live="polite" className="sr-only">
        {text}
      </p>
    </div>
  );
}
