// Kalender (spec §5.3): months, the six-week grid, and which tasks sit on which day. Dates are WIB calendar
// days ("YYYY-MM-DD") and months "YYYY-MM"; arithmetic runs in UTC, so the browser's own zone never matters.

import { PRIORITY_RANK } from "./board";
import { isMutedCategory } from "./categoryColor";
import { CAL_PARAM } from "./layouts";
import type { Item, StatusCategory } from "./types";
import { addDays, formatWeekdayDayMonth } from "./wib";

const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

/** Monday first (G7): the column heading, and its full name for screen readers. */
export const WEEKDAYS: readonly (readonly [short: string, full: string])[] = [
  ["Sen", "Senin"],
  ["Sel", "Selasa"],
  ["Rab", "Rabu"],
  ["Kam", "Kamis"],
  ["Jum", "Jumat"],
  ["Sab", "Sabtu"],
  ["Min", "Minggu"],
];

type CategoryOf = (it: Item) => StatusCategory;

export const monthOf = (date: string): string => date.slice(0, 7);

/** The month `cal=` asks for; missing or not a month (years 1900–9998): the month of `today`. */
export function calMonthOf(params: URLSearchParams, today: string): string {
  const v = params.get(CAL_PARAM) ?? "";
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) && v >= "1900-01" && v < "9999" ? v : monthOf(today);
}

/** `month` plus `n` months (n may be negative). */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** "Desember 2026" */
export function monthTitle(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/** The day of `date` in `month`, or the month's last day when it is shorter. */
export function sameDayIn(date: string, month: string): string {
  const same = `${month}-${date.slice(8)}`;
  const last = addDays(`${shiftMonth(month, 1)}-01`, -1);
  return same < last ? same : last;
}

/** The six weeks shown for `month`: 42 days from the Monday on or before the 1st. */
export function monthGrid(month: string): string[] {
  const first = `${month}-01`;
  const sinceMonday = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, i) => addDays(first, i - sinceMonday));
}

/** Inside one day (plan R18): work still open first, then Mendesak → Tidak ada, then the task number (one still being created has none: last). */
export function compareInDay(categoryOf: CategoryOf): (a: Item, b: Item) => number {
  const closed = (it: Item) => Number(isMutedCategory(categoryOf(it)));
  const number = (it: Item) => it.number || Number.MAX_SAFE_INTEGER;
  return (a, b) => closed(a) - closed(b) || PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || number(a) - number(b);
}

/** The tasks due on each of `dates` (the due date only, G5); a day without any has no entry. */
export function chipsByDay(items: Iterable<Item>, dates: readonly string[], categoryOf: CategoryOf): Map<string, Item[]> {
  const shown = new Set(dates);
  const out = new Map<string, Item[]>();
  for (const it of items) {
    if (!it.due_date || !shown.has(it.due_date)) continue;
    const day = out.get(it.due_date);
    if (day) day.push(it);
    else out.set(it.due_date, [it]);
  }
  const order = compareInDay(categoryOf);
  for (const day of out.values()) day.sort(order);
  return out;
}

/** Due before today and not Selesai or Dibatalkan: the same rule as the filter's "Terlambat". */
export function isOverdue(it: Item, today: string, category: StatusCategory): boolean {
  return !!it.due_date && it.due_date < today && !isMutedCategory(category);
}

/** "Sel, 22 Des, 3 task" */
export function dayCellLabel(date: string, n: number): string {
  return `${formatWeekdayDayMonth(date)}, ${n} task`;
}

/** The phone agenda: the days of `month` that have a task due, in order. */
export function agendaDays(items: Iterable<Item>, month: string, categoryOf: CategoryOf): { date: string; items: Item[] }[] {
  const days = monthGrid(month).filter((d) => monthOf(d) === month);
  const by = chipsByDay(items, days, categoryOf);
  return days.flatMap((date) => {
    const list = by.get(date);
    return list ? [{ date, items: list }] : [];
  });
}

const daysBetween = (from: string, to: string): number => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

/**
 * The PATCH that moves the due date of `it` to `newDue` (null clears it). A start date after the new due date
 * moves along by the same number of days, so the task keeps its length (G6); without an old due date there is
 * no length to keep and the start becomes the new due date (plan R19).
 */
export function moveDuePatch(it: Item, newDue: string | null): { body: { due_date: string | null; start_date?: string }; shiftedStart: string | null } {
  if (newDue === null || !it.start_date || it.start_date <= newDue) return { body: { due_date: newDue }, shiftedStart: null };
  const start = it.due_date ? addDays(it.start_date, daysBetween(it.due_date, newDue)) : newDue;
  return { body: { due_date: newDue, start_date: start }, shiftedStart: start };
}
