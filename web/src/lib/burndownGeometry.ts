// The burndown chart's numbers and shapes (spec §5.7), kept apart from the
// SVG so they can be tested: the api computes every day (cycles.Compute); the
// web only scales them into a box and words them.

import { metricUnit } from "./cycles";
import { formatDayMonth, formatWeekdayDayMonth } from "./wib";

/** cycles.Day: scope and remaining are null for the days after today; ideal is always set. */
export interface Day {
  date: string;
  scope: number | null;
  remaining: number | null;
  ideal: number;
}

/** cycles.Burndown (GET /api/cycles/{id}/burndown). */
export interface Burndown {
  metric: "points" | "count";
  days: Day[];
  /** The state at min(now, end of the last day): an ended cycle reports its last day. */
  current: { scope: number; remaining: number; done: number };
}

export interface ChartPoint {
  x: number;
  y: number;
  day: Day;
}

export interface Geometry {
  ideal: string;
  scope: string;
  remaining: string;
  /** x of the last day that has numbers (today, or the last day of an ended cycle); null when none has. */
  todayX: number | null;
  /** One per day: on the remaining line, or on the ideal line for a future day. */
  points: ChartPoint[];
  /** The top of the y scale (a nice number ≥ every value) and its gridline values, 0 first. */
  yMax: number;
  ticks: number[];
  /** Maps a value to its y. */
  y: (v: number) => number;
}

/** Most gridline steps above 0. */
const MAX_STEPS = 5;

/**
 * The y scale's top and gridline step: the smallest step from 1, 2, 5 × 10^k
 * that covers v in at most 5 steps (integers only: points and counts are
 * whole); 0–4 by ones for small values, so a flat or tiny chart keeps a scale.
 */
export function niceMax(v: number): { max: number; step: number } {
  if (v <= 4) return { max: 4, step: 1 };
  for (let mag = 1; ; mag *= 10) {
    for (const m of [1, 2, 5]) {
      const step = m * mag;
      const n = Math.ceil(v / step);
      if (n <= MAX_STEPS) return { max: n * step, step };
    }
  }
}

const r = (n: number) => Math.round(n * 100) / 100;

function path(pts: { x: number; y: number }[]): string {
  return pts.map((p, i) => `${i === 0 ? "M" : "L"}${r(p.x)},${r(p.y)}`).join("");
}

/**
 * Scales `days` into a width × height box (0,0 top left; the caller adds the
 * margins). x spreads the days evenly (one day sits in the middle); y runs
 * from 0 at the bottom to the nice maximum at the top. The scope and remaining
 * lines stop at the last day with numbers.
 */
export function burndownGeometry(days: Day[], width: number, height: number): Geometry {
  const n = days.length;
  let max = 0;
  for (const d of days) max = Math.max(max, d.ideal, d.scope ?? 0, d.remaining ?? 0);
  const { max: yMax, step } = niceMax(max);
  const x = (i: number) => (n <= 1 ? width / 2 : (i * width) / (n - 1));
  const y = (v: number) => height - (v / yMax) * height;
  const known = days.map((d, i) => ({ d, i })).filter(({ d }) => d.scope !== null && d.remaining !== null);
  const last = known.at(-1);
  return {
    ideal: path(days.map((d, i) => ({ x: x(i), y: y(d.ideal) }))),
    scope: path(known.map(({ d, i }) => ({ x: x(i), y: y(d.scope!) }))),
    remaining: path(known.map(({ d, i }) => ({ x: x(i), y: y(d.remaining!) }))),
    todayX: last ? r(x(last.i)) : null,
    points: days.map((d, i) => ({ x: r(x(i)), y: r(y(d.remaining ?? d.ideal)), day: d })),
    yMax,
    ticks: Array.from({ length: yMax / step + 1 }, (_, k) => k * step),
    y,
  };
}

/** Every how many days an x label fits, labels at least `minGap` px apart. */
export function sparseLabelStep(n: number, width: number, minGap: number): number {
  if (n <= 1) return 1;
  const spacing = width / (n - 1);
  return Math.max(1, Math.ceil(minGap / spacing));
}

/** 4 → "4", 12.857 → "12,9" (ideal values are fractions). */
export function formatAmount(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(".", ",");
}

/** The index of the WIB date `today` in `days`, -1 when the cycle has not started or has ended. */
export function todayIndex(days: Day[], today: string): number {
  return days.findIndex((d) => d.date === today);
}

/** The text before the chart: "Sisa 12 dari 30 poin · ideal hari ini 15" (no ideal part when today is not a day of the cycle). */
export function summaryText(b: Burndown, todayIdx: number): string {
  const unit = metricUnit(b.metric);
  const head = `Sisa ${b.current.remaining} dari ${b.current.scope} ${unit}`;
  const today = todayIdx >= 0 ? b.days[todayIdx] : undefined;
  return today ? `${head} · ideal hari ini ${formatAmount(today.ideal)}` : head;
}

/** "Sel 15 Des": the weekday and the date, no comma (the chart's tooltip). */
export function dayLabel(date: string): string {
  return formatWeekdayDayMonth(date).replace(",", "");
}

/** The tooltip of one day: "Sel 15 Des · sisa 12 dari 30 poin"; a day still to come shows its ideal. */
export function tooltipText(d: Day, metric: string): string {
  const unit = metricUnit(metric);
  if (d.scope === null || d.remaining === null) return `${dayLabel(d.date)} · ideal ${formatAmount(d.ideal)} ${unit}`;
  return `${dayLabel(d.date)} · sisa ${d.remaining} dari ${d.scope} ${unit}`;
}

/** "15 Des": the x labels and the table's dates. */
export const axisDate = (date: string) => formatDayMonth(date);

/**
 * The note under the chart when every task joined after the first day: the ideal line starts from the scope at
 * the END of day 1 (spec §5.7 ruling), so it lies flat at 0. The line itself stays as the ruling defines it.
 */
export function idealNote(b: Burndown): string | null {
  const first = b.days[0]?.scope ?? null;
  if (first !== 0 || !b.days.some((d) => (d.scope ?? 0) > 0)) return null;
  return "Garis ideal dihitung dari task yang ada di akhir hari pertama.";
}

/**
 * The cycle's task list shows the tasks on the board; the burndown also counts the archived ones (spec §5.7:
 * "Item arsip … tetap dihitung di siklusnya"). `scope` is the burndown's current count (metric count), `listed`
 * the list's length. A list that runs ahead of the answer (a task just added) gets no note.
 */
export function archivedInCycleText(scope: number, listed: number): string | null {
  const n = scope - listed;
  return n > 0 ? `${n} task lain di siklus ini sudah diarsipkan. Task arsip tetap dihitung di burndown.` : null;
}
