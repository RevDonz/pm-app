// Gantt's geometry (spec §5.4), pure: rows, the date range, bars, dependency arrows, conflicts and the words
// on a bar. Dates are WIB calendar days ("YYYY-MM-DD"); x is in px from the start of the range's first day.

import { compareItems } from "./board";
import { isMutedCategory } from "./categoryColor";
import { GZ_PARAM } from "./layouts";
import { blocking, type CategoryOf } from "./subtasks";
import type { Item, Relation, StatusCategory } from "./types";
import { addDays, formatDayMonth, formatDayMonthYear, formatWeekdayDayMonth } from "./wib";

// --- scale ---------------------------------------------------------------------

export type GanttZoom = "day" | "week" | "month";
export const PX_PER_DAY: Record<GanttZoom, number> = { day: 32, week: 14, month: 4 };
export const GANTT_ZOOMS: readonly { zoom: GanttZoom; label: string }[] = [
  { zoom: "day", label: "Hari" },
  { zoom: "week", label: "Minggu" },
  { zoom: "month", label: "Bulan" },
];

/** The zoom in the URL (`gz=`); Minggu without one. */
export function ganttZoomOf(params: URLSearchParams): GanttZoom {
  const v = params.get(GZ_PARAM);
  return GANTT_ZOOMS.find((z) => z.zoom === v)?.zoom ?? "week";
}

export interface DateRange {
  start: string;
  end: string;
}

/** The calendar day as a whole number; the difference of two is the days between them. */
export const dayNumber = (date: string): number => Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000;
/** The days of a range, both ends included. */
export const daysIn = (r: DateRange): number => dayNumber(r.end) - dayNumber(r.start) + 1;
/** 0 = Sunday. */
const weekday = (day: number): number => (((day + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday

// --- rows ----------------------------------------------------------------------

export type BarKind = "range" | "milestone" | "start-only";

/** The days a task covers, or null without dates. Due before start (old data): from the earlier to the later. */
export function barSpan(it: Pick<Item, "start_date" | "due_date">): (DateRange & { kind: BarKind }) | null {
  const start = it.start_date?.slice(0, 10);
  const due = it.due_date?.slice(0, 10);
  if (start && due) return start <= due ? { kind: "range", start, end: due } : { kind: "range", start: due, end: start };
  if (due) return { kind: "milestone", start: due, end: due };
  return start ? { kind: "start-only", start, end: start } : null;
}

export interface GanttRow {
  item: Item;
  depth: 0 | 1;
  /** A sub-task whose parent has no row here: "↳ BIL-140". */
  parentKey?: string;
}

/**
 * The tasks with a date, by start (a task with only a due date: by that), then due, then board order; a
 * sub-task sits right under its parent when that has a row. Tasks without dates go to `unscheduled`.
 * `parentKeyOf(id)` is the key of the parent of task `id`.
 */
export function ganttRows(items: Item[], parentKeyOf: (id: string) => string | undefined): { rows: GanttRow[]; unscheduled: Item[] } {
  const unscheduled: Item[] = [];
  const dated: { item: Item; start: string; end: string }[] = [];
  for (const item of items) {
    const s = barSpan(item);
    if (s) dated.push({ item, start: s.start, end: s.end });
    else unscheduled.push(item);
  }
  dated.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : compareItems(a.item, b.item)));
  const parentOf = new Map(dated.map(({ item }) => [item.id, item.parent_id ?? null]));
  // One level only: a parent that is itself a sub-task with a row does not take children under it.
  const isRoot = (id: string) => {
    const p = parentOf.get(id);
    return !p || !parentOf.has(p);
  };
  const children = new Map<string, Item[]>();
  const top: Item[] = [];
  for (const { item } of dated) {
    const p = item.parent_id;
    if (p && p !== item.id && parentOf.has(p) && isRoot(p)) {
      const list = children.get(p);
      if (list) list.push(item);
      else children.set(p, [item]);
    } else top.push(item);
  }
  const rows: GanttRow[] = [];
  for (const item of top) {
    const parentKey = item.parent_id ? parentKeyOf(item.id) : undefined;
    rows.push(parentKey ? { item, depth: 0, parentKey } : { item, depth: 0 });
    for (const child of children.get(item.id) ?? []) rows.push({ item: child, depth: 1 });
  }
  return { rows, unscheduled: unscheduled.sort(compareItems) };
}

/**
 * The row Gantt opens at: the first whose bar crosses today, else the first that starts later, else the last.
 * For a sub-task its parent's row.
 */
export function openingRow(rows: readonly GanttRow[], today: string): number {
  const spans = rows.map((r) => barSpan(r.item)!);
  let i = spans.findIndex((s) => s.start <= today && s.end >= today);
  if (i < 0) i = spans.findIndex((s) => s.start > today);
  if (i < 0) i = rows.length - 1;
  while (i > 0 && rows[i].depth === 1) i--;
  return i;
}

// --- range and bars --------------------------------------------------------------

const DAYS_BEFORE_TODAY = 730;
const MAX_DAYS = 1096;

/**
 * The days the timeline covers: 7 before the first start … 14 after the last due date, today always among
 * them, at most three years (R20: start ≥ today − 730, 1 096 days in all). What lies outside is cut off.
 */
export function ganttRange(items: Item[], today: string): DateRange {
  let min = today;
  let max = today;
  for (const it of items) {
    const s = barSpan(it);
    if (!s) continue;
    if (s.start < min) min = s.start;
    if (s.end > max) max = s.end;
  }
  return clampRange(addDays(min, -7), addDays(max, 14), today);
}

function clampRange(rawStart: string, rawEnd: string, today: string): DateRange {
  const floor = addDays(today, -DAYS_BEFORE_TODAY);
  const start = rawStart < floor ? floor : rawStart;
  const ceiling = addDays(start, MAX_DAYS - 1);
  return { start, end: rawEnd > ceiling ? ceiling : rawEnd };
}

/** `base` grown to hold a bar being moved to `dates`, with the same margins and limits; `base` itself when it fits. */
export function stretchRange(base: DateRange, dates: TaskDates, today: string): DateRange {
  const s = barSpan(dates);
  if (!s) return base;
  const from = addDays(s.start, -7);
  const to = addDays(s.end, 14);
  if (from >= base.start && to <= base.end) return base;
  return clampRange(from < base.start ? from : base.start, to > base.end ? to : base.end, today);
}

/** `w` is never zero; a milestone and a start-only bar take their one day. */
export interface BarGeom {
  kind: BarKind;
  x: number;
  w: number;
}

/** A start-only bar is drawn at least this wide: one day at Bulan is 4 px, and it fades out. */
const START_ONLY_MIN = 28;
/** The width a bar is drawn at. */
export const drawnWidth = (g: BarGeom): number => (g.kind === "start-only" ? Math.max(g.w, START_ONLY_MIN) : g.w);

/** Where the task's bar goes, cut off at the edges of the range; null without dates or wholly outside (outsideDate). */
export function barGeometry(it: Pick<Item, "start_date" | "due_date">, range: DateRange, zoom: GanttZoom): BarGeom | null {
  const s = barSpan(it);
  if (!s) return null;
  const first = dayNumber(range.start);
  const from = Math.max(dayNumber(s.start), first);
  const to = Math.min(dayNumber(s.end), dayNumber(range.end));
  if (from > to) return null;
  const px = PX_PER_DAY[zoom];
  return { kind: s.kind, x: (from - first) * px, w: (to - from + 1) * px };
}

/** Which ends of the bar the edge of the range cuts off. */
export function barCut(it: Pick<Item, "start_date" | "due_date">, range: DateRange): { start: boolean; end: boolean } {
  const s = barSpan(it);
  return { start: !!s && s.start < range.start, end: !!s && s.end > range.end };
}

/** A task wholly outside the range: the side it lies on and its date nearest to it ("3 Jan 2099"). */
export function outsideDate(it: Pick<Item, "start_date" | "due_date">, range: DateRange): { side: "before" | "after"; date: string } | null {
  const s = barSpan(it);
  if (!s) return null;
  if (s.end < range.start) return { side: "before", date: formatDayMonthYear(s.end) };
  if (s.start > range.end) return { side: "after", date: formatDayMonthYear(s.start) };
  return null;
}

/** The room between a bar and the label beside it: an arrow turns down in it (ELBOW). */
export const LABEL_GAP = 14;

/** Where the label and badge of a bar go: inside it, after it, or before it when the timeline ends there. */
export function labelPlace(g: BarGeom, content: number, total: number): "inside" | "after" | "before" {
  const wide = g.kind === "range";
  // Inside only with some of the fill left to see beside the label's plate.
  if (wide && g.w >= content + 48) return "inside";
  if (g.x + drawnWidth(g) + LABEL_GAP + content <= total) return "after";
  if (g.x >= content + LABEL_GAP) return "before";
  return wide && g.w >= 120 ? "inside" : "after";
}

// --- dependencies ------------------------------------------------------------------

/**
 * "Bentrok" (R21): B starts on or before A's due date while A is still open. A without a due date, done,
 * cancelled or archived never conflicts (F10).
 */
export function isConflict(blocker: Item, blocked: Item, blockerCategory: StatusCategory): boolean {
  const start = (blocked.start_date ?? blocked.due_date)?.slice(0, 10);
  const due = blocker.due_date?.slice(0, 10);
  return !!start && !!due && !blocker.archived_at && !isMutedCategory(blockerCategory) && start <= due;
}

const MAX_KEYS = 2;
function joinKeys(list: Item[]): string {
  const keys = list.sort((a, b) => a.number - b.number).map((i) => i.key);
  return keys.length > MAX_KEYS + 1 ? `${keys.slice(0, MAX_KEYS).join(", ")} dan ${keys.length - MAX_KEYS} lainnya` : keys.join(", ");
}

export const pairKey = (from: string, to: string) => `${from}>${to}`;

/**
 * Per blocked task, the keys of its open blockers and of those it conflicts with, as text (so a row that
 * takes them stays memoised), plus the conflicting pairs. A done or cancelled task is neither blocked nor in
 * conflict any more. `items`: the whole project, also what a filter hides.
 */
export function blockInfo(relations: Iterable<Relation>, items: Map<string, Item>, categoryOf: CategoryOf) {
  const by = new Map<string, Item[]>();
  const clash = new Map<string, Item[]>();
  const pairs = new Map<string, true>();
  const add = (m: Map<string, Item[]>, id: string, it: Item) => void (m.get(id)?.push(it) ?? m.set(id, [it]));
  for (const r of relations) {
    if (r.kind !== "blocks" || !blocking(r.from_item_id, items, categoryOf)) continue;
    const from = items.get(r.from_item_id)!;
    const to = items.get(r.to_item_id);
    if (!to || isMutedCategory(categoryOf(to.status_id) ?? "backlog")) continue;
    add(by, to.id, from);
    if (isConflict(from, to, categoryOf(from.status_id) ?? "backlog")) {
      add(clash, to.id, from);
      pairs.set(pairKey(from.id, to.id), true);
    }
  }
  const text = (m: Map<string, Item[]>) => new Map([...m].map(([id, list]) => [id, joinKeys(list)]));
  return { blockedBy: text(by), conflictWith: text(clash), pairs };
}

/** Half a milestone's width, point to point. */
export const MILESTONE_HALF = 9;
/** How far an arrow runs straight out of a bar and into the next. */
const ELBOW = 8;
export const MAX_ARROWS = 500;

/** Where the bar ends and an arrow leaves it. */
export const endX = (g: BarGeom) => (g.kind === "milestone" ? g.x + g.w / 2 + MILESTONE_HALF : g.x + drawnWidth(g));
const startX = (g: BarGeom) => (g.kind === "milestone" ? g.x + g.w / 2 - MILESTONE_HALF : g.x);

export interface Arrow {
  from: string;
  to: string;
  d: string;
  conflict: boolean;
}
export interface Viewport {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * The elbow paths of the `blocks` relations, from the end of A to the start of B, for the pairs that both have
 * a bar and whose path touches the viewport (so also one that only passes through it). At most `max`, the
 * conflicts first.
 * No walk through the graph: a long cycle costs no more than its pairs.
 */
export function blockArrows(o: {
  relations: Iterable<Relation>;
  rowIndex: ReadonlyMap<string, number>;
  geometry: (id: string) => BarGeom | null;
  viewport: Viewport;
  rowHeight: number;
  conflict: (from: string, to: string) => boolean;
  max?: number;
}): { arrows: Arrow[]; truncated: boolean } {
  const { rowIndex, geometry, viewport: v, rowHeight, max = MAX_ARROWS } = o;
  const pairs = [...o.relations].filter((r) => r.kind === "blocks").map((r) => ({ r, conflict: o.conflict(r.from_item_id, r.to_item_id) }));
  const arrows: Arrow[] = [];
  for (const { r, conflict } of [...pairs.filter((p) => p.conflict), ...pairs.filter((p) => !p.conflict)]) {
    const from = rowIndex.get(r.from_item_id);
    const to = rowIndex.get(r.to_item_id);
    if (from === undefined || to === undefined || from === to) continue;
    // Wholly above or below: no geometry needed.
    if ((Math.max(from, to) + 1) * rowHeight < v.top || Math.min(from, to) * rowHeight > v.bottom) continue;
    const a = geometry(r.from_item_id);
    const b = geometry(r.to_item_id);
    if (!a || !b) continue;
    const ax = endX(a);
    const bx = startX(b);
    const ay = (from + 0.5) * rowHeight;
    const by = (to + 0.5) * rowHeight;
    const out = ax + ELBOW;
    const back = bx - ELBOW;
    // Straight down when there is room between the two, else around, along the line between A's row and the next.
    const turn = ay + (to > from ? rowHeight / 2 : -rowHeight / 2);
    const points: [number, number][] = back >= out ? [[ax, ay], [out, ay], [out, by], [bx, by]] : [[ax, ay], [out, ay], [out, turn], [back, turn], [back, by], [bx, by]];
    if (!points.some((p, i) => i > 0 && touches(points[i - 1], p, v))) continue;
    if (arrows.length === max) return { arrows, truncated: true };
    let d = `M${ax} ${ay}`;
    for (let i = 1; i < points.length; i++) d += points[i][1] === points[i - 1][1] ? `H${points[i][0]}` : `V${points[i][1]}`;
    arrows.push({ from: r.from_item_id, to: r.to_item_id, d, conflict });
  }
  return { arrows, truncated: false };
}

/** A horizontal or vertical line against the viewport. */
function touches(p: [number, number], q: [number, number], v: Viewport): boolean {
  return Math.min(p[0], q[0]) <= v.right && Math.max(p[0], q[0]) >= v.left && Math.min(p[1], q[1]) <= v.bottom && Math.max(p[1], q[1]) >= v.top;
}

const ARROWS_MEASURE = "pm:gantt-arrows";
/** blockArrows, timed as `pm:gantt-arrows` (R22). Only the last measure stays in the browser's buffer; an observer sees them all. */
export function measuredArrows(o: Parameters<typeof blockArrows>[0]): ReturnType<typeof blockArrows> {
  const start = performance.now();
  const out = blockArrows(o);
  performance.clearMeasures(ARROWS_MEASURE);
  performance.measure(ARROWS_MEASURE, { start, end: performance.now() });
  return out;
}

// --- words -------------------------------------------------------------------------

/** "15–22 Des", "28 Nov – 3 Des", one day "22 Des"; with the years when they differ. */
export function rangeText(start: string, due: string): string {
  if (start === due) return formatDayMonth(start);
  if (start.slice(0, 7) === due.slice(0, 7)) return `${Number(start.slice(8, 10))}–${formatDayMonth(due)}`;
  const text = start.slice(0, 4) === due.slice(0, 4) ? formatDayMonth : formatDayMonthYear;
  return `${text(start)} – ${text(due)}`;
}

export const dayCount = (r: DateRange) => `${daysIn(r)} hari`;

export interface BarCtx {
  blockedBy?: string;
  conflictWith?: string;
}

/** A bar's accessible name: it carries everything the drawing says. */
export function barName(it: Item, ctx: BarCtx = {}): string {
  const s = barSpan(it);
  let when = "";
  if (s?.kind === "range") when = `, ${rangeText(s.start, s.end)}, ${dayCount(s)}`;
  else if (s?.kind === "milestone") when = `, tenggat ${formatWeekdayDayMonth(s.end)}`;
  else if (s) when = `, mulai ${formatWeekdayDayMonth(s.start)}, belum ada tenggat`;
  return `${it.key} ${it.title}${when}${ctx.blockedBy ? `, diblokir oleh ${ctx.blockedBy}` : ""}${ctx.conflictWith ? `, bentrok: mulai sebelum tenggat ${ctx.conflictWith}` : ""}`;
}

/** The badge on a task that starts before its blocker is due. */
export const conflictText = (keys: string) => `Bentrok: mulai sebelum tenggat ${keys}`;

/** "Sel 22 Des" */
const shortDay = (date: string) => formatWeekdayDayMonth(date).replace(",", "");

/** "BIL-142 · Sel 15 Des – Sel 22 Des · 8 hari" */
export function barTooltip(it: Item): string {
  const s = barSpan(it);
  if (!s) return it.key;
  if (s.kind === "start-only") return `${it.key} · Mulai ${shortDay(s.start)} · Belum ada tenggat`;
  if (s.kind === "milestone") return `${it.key} · Tenggat ${shortDay(s.end)}`;
  return `${it.key} · ${shortDay(s.start)}${s.start === s.end ? "" : ` – ${shortDay(s.end)}`} · ${dayCount(s)}`;
}

/** `date` plus `n` working days (Monday to Friday). */
export function workdaysAfter(date: string, n: number): string {
  let d = date;
  for (let left = n; left > 0; ) {
    d = addDays(d, 1);
    const w = weekday(dayNumber(d));
    if (w !== 0 && w !== 6) left--;
  }
  return d;
}

// --- scheduling ----------------------------------------------------------------------

const EDIT_WIDTH = 1024;

/** Dates are changed on the timeline only on a wide screen with a mouse, and not in an archived project (G9). */
export function canEditGantt(o: { width: number; finePointer: boolean; archived: boolean }): boolean {
  return o.width >= EDIT_WIDTH && o.finePointer && !o.archived;
}

/** What one change on the timeline sends: always both dates. */
export interface TaskDates {
  start_date: string | null;
  due_date: string | null;
}
export const datesOf = (it: Pick<Item, "start_date" | "due_date">): TaskDates => ({ start_date: it.start_date?.slice(0, 10) ?? null, due_date: it.due_date?.slice(0, 10) ?? null });
export const sameDates = (a: TaskDates, b: TaskDates): boolean => a.start_date === b.start_date && a.due_date === b.due_date;

export type DragMode = "move" | "start" | "end";

/**
 * The dates after moving the whole bar, its start or its end by `deltaDays`; at least one day stays. Reads the
 * bar as it is drawn, so old data with due before start comes out in the right order. A date the task does not
 * have stays away when the bar is moved (a milestone stays a milestone); pulling that end gives it one.
 */
export function dragDates(it: Pick<Item, "start_date" | "due_date">, mode: DragMode, deltaDays: number): TaskDates {
  const s = barSpan(it);
  if (!s) return datesOf(it);
  const hasStart = s.kind !== "milestone";
  const hasDue = s.kind !== "start-only";
  if (mode === "move") return { start_date: hasStart ? addDays(s.start, deltaDays) : null, due_date: hasDue ? addDays(s.end, deltaDays) : null };
  if (mode === "start") {
    const start = addDays(s.start, deltaDays);
    return hasDue ? { start_date: start < s.end ? start : s.end, due_date: s.end } : { start_date: start, due_date: null };
  }
  const due = addDays(s.end, deltaDays);
  return hasStart ? { start_date: s.start, due_date: due > s.start ? due : s.start } : { start_date: null, due_date: due };
}

/** Dates in words, for the live region and the label of a bar being moved: "15–22 Des", "tenggat 22 Des", "mulai 15 Des". */
export function datesText(d: TaskDates): string {
  const s = barSpan(d);
  if (!s) return "tanpa tanggal";
  if (s.kind === "range") return rangeText(s.start, s.end);
  return `${s.kind === "milestone" ? "tenggat" : "mulai"} ${formatDayMonth(s.start)}`;
}

// --- axis ----------------------------------------------------------------------------

export interface Tick {
  /** The tick's first day. */
  date: string;
  x: number;
  w: number;
  label: string;
  /** Day scale: the weekday under the number. */
  sub?: string;
}

/** Days from the range's start to its first Saturday (negative: a Sunday start is inside a weekend). For the weekend shading. */
export const firstSaturday = (start: string): number => {
  const w = weekday(dayNumber(start));
  return w === 0 ? -1 : 6 - w;
};
/** Days from the range's start to its first Monday (weeks start on Monday, G7). */
export const firstMonday = (start: string): number => (8 - weekday(dayNumber(start))) % 7;

/**
 * The two lines of the timeline's header, only what touches the window (px): months over days (Hari), months
 * over Mondays (Minggu), years over months (Bulan).
 */
export function axisTicks(range: DateRange, zoom: GanttZoom, win: { left: number; right: number }): { top: Tick[]; bottom: Tick[] } {
  const px = PX_PER_DAY[zoom];
  const total = daysIn(range);
  const from = Math.max(0, Math.floor(win.left / px));
  const to = Math.min(total, Math.ceil(win.right / px)); // exclusive
  const offset = (date: string) => dayNumber(date) - dayNumber(range.start);

  // Calendar periods (months or years) from the one holding `from`, cut off at the range.
  const periods = (months: 1 | 12, label: (first: string) => string): Tick[] => {
    const out: Tick[] = [];
    const at = addDays(range.start, from);
    const y = Number(at.slice(0, 4));
    let m = months === 12 ? 0 : Number(at.slice(5, 7)) - 1;
    const iso = () => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    for (let first = iso(); offset(first) < to; ) {
      const start = Math.max(0, offset(first));
      m += months; // Date.UTC carries month 12 into the next year
      const next = iso();
      const end = Math.min(total, offset(next));
      out.push({ date: first, x: start * px, w: (end - start) * px, label: label(first) });
      first = next;
    }
    return out;
  };
  const month = (d: string) => formatDayMonth(d).split(" ")[1];

  if (zoom === "month") return { top: periods(12, (d) => d.slice(0, 4)), bottom: periods(1, month) };
  const top = periods(1, (d) => `${month(d)} ${d.slice(0, 4)}`);
  const bottom: Tick[] = [];
  if (zoom === "day") {
    for (let i = from; i < to; i++) {
      const date = addDays(range.start, i);
      bottom.push({ date, x: i * px, w: px, label: String(Number(date.slice(8))), sub: formatWeekdayDayMonth(date).slice(0, 3) });
    }
  } else {
    const monday = firstMonday(range.start);
    for (let i = monday + 7 * Math.max(0, Math.floor((from - monday) / 7)); i < to; i += 7) {
      const date = addDays(range.start, i);
      bottom.push({ date, x: i * px, w: 7 * px, label: formatDayMonth(date) });
    }
  }
  return { top, bottom };
}
