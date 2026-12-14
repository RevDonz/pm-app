// Cycles (sprints, spec §5.7): their state from WIB dates, the texts of the
// cycle cards and the task panel's select, the create dialog's defaults and
// checks. Dates are WIB calendar days "YYYY-MM-DD" (lib/wib.ts); "today" always
// comes from todayWIB / useTodayWIB, never the machine's zone.

import { ApiError, isProjectBusy } from "./api";
import type { Cycle } from "./types";
import { addDays, formatDayMonth } from "./wib";

export type CycleState = "upcoming" | "current" | "ended";

/** The state of `c` on the WIB date `today` (api cycles.State): dates compare as strings. */
export function cycleState(c: Pick<Cycle, "start_date" | "end_date">, today: string): CycleState {
  if (c.start_date > today) return "upcoming";
  if (c.end_date < today) return "ended";
  return "current";
}

/** The group headings of /cycles; "Berakhir" on purpose, never "Selesai" (a status word). */
export const STATE_LABEL: Record<CycleState, string> = {
  current: "Berjalan",
  upcoming: "Akan datang",
  ended: "Berakhir",
};

/** Whole days from `a` to `b` (b − a), both WIB dates. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Days of a cycle, both ends included ("14–27 Des" is 14 days). */
export function cycleLength(start: string, end: string): number {
  return daysBetween(start, end) + 1;
}

const year = (d: string) => d.slice(0, 4);

/** "14–27 Des", "28 Des – 10 Jan 2027", "3–16 Nov 2025": the year only when it is not today's. */
export function cycleDatesText(c: Pick<Cycle, "start_date" | "end_date">, today: string): string {
  const { start_date: s, end_date: e } = c;
  const tail = year(e) !== year(today) || year(s) !== year(e) ? ` ${year(e)}` : "";
  if (s.slice(0, 7) === e.slice(0, 7)) return `${Number(s.slice(8))}–${formatDayMonth(e)}${tail}`;
  return `${formatDayMonth(s)} – ${formatDayMonth(e)}${tail}`;
}

/**
 * "14–27 Des · sisa 4 hari" (today counts: on 24 Des, 24–27 are left), "· hari
 * terakhir" on the end date, "· mulai besok" / "· mulai 4 hari lagi" before
 * the start, "· berakhir" after the end.
 */
export function cycleRangeText(c: Pick<Cycle, "start_date" | "end_date">, today: string): string {
  const dates = cycleDatesText(c, today);
  switch (cycleState(c, today)) {
    case "current": {
      const left = daysBetween(today, c.end_date) + 1;
      return `${dates} · ${left === 1 ? "hari terakhir" : `sisa ${left} hari`}`;
    }
    case "upcoming": {
      const until = daysBetween(today, c.start_date);
      return `${dates} · ${until === 1 ? "mulai besok" : `mulai ${until} hari lagi`}`;
    }
    case "ended":
      return `${dates} · berakhir`;
  }
}

/** /cycles groups: Berjalan (at most one), Akan datang by start date, Berakhir newest first. */
export function groupCycles(cycles: Iterable<Cycle>, today: string): Record<CycleState, Cycle[]> {
  const out: Record<CycleState, Cycle[]> = { current: [], upcoming: [], ended: [] };
  for (const c of cycles) out[cycleState(c, today)].push(c);
  const byStart = (a: Cycle, b: Cycle) => a.start_date.localeCompare(b.start_date) || a.id.localeCompare(b.id);
  out.current.sort(byStart);
  out.upcoming.sort(byStart);
  out.ended.sort((a, b) => b.end_date.localeCompare(a.end_date) || b.id.localeCompare(a.id));
  return out;
}

/** The ended cycles listed before "Tampilkan semua". */
export const ENDED_SHOWN = 10;

export interface CycleDraft {
  name: string;
  start_date: string;
  end_date: string;
}

/** The default length: two weeks, both ends included. */
export const DEFAULT_CYCLE_DAYS = 14;

/**
 * The create dialog's defaults (spec §5.7): "Sprint {n}" where n follows the
 * number of cycles and the highest "Sprint N" already used, start today,
 * end start + 13. When today already lies in a cycle (today would be a
 * certain cycle_overlap) the start moves to the day after the last cycle that
 * has not ended. When the next cycle starts inside those two weeks, the end
 * is the day before it.
 */
export function defaultCycleDraft(cycles: Cycle[], today: string): CycleDraft {
  let n = cycles.length + 1;
  for (const c of cycles) {
    const m = /^Sprint\s+(\d{1,6})$/i.exec(c.name.trim());
    if (m) n = Math.max(n, Number(m[1]) + 1);
  }
  let start = today;
  if (cycles.some((c) => c.start_date <= today && today <= c.end_date)) {
    const last = cycles.filter((c) => c.end_date >= today).reduce((a, c) => (c.end_date > a ? c.end_date : a), today);
    start = addDays(last, 1);
  }
  let end = addDays(start, DEFAULT_CYCLE_DAYS - 1);
  const next = cycles.filter((c) => c.start_date > start).reduce<string | null>((a, c) => (a === null || c.start_date < a ? c.start_date : a), null);
  if (next !== null && next <= end) end = addDays(next, -1);
  return { name: `Sprint ${n}`, start_date: start, end_date: end };
}

export interface CycleOption {
  value: string;
  label: string;
  disabled: boolean;
}

/**
 * The task panel's "Siklus (sprint)" options: "Tanpa siklus", the running
 * cycle, the upcoming ones by start date. Ended cycles take no new tasks
 * (ruling F31), so they are not offered, except the item's own, kept as a
 * disabled "{nama} (berakhir)" so the select still shows where it is.
 */
export function cycleSelectOptions(cycles: Iterable<Cycle>, today: string, itemCycleId: string | null | undefined): CycleOption[] {
  const g = groupCycles(cycles, today);
  const out: CycleOption[] = [{ value: "", label: "Tanpa siklus", disabled: false }];
  for (const c of [...g.current, ...g.upcoming]) out.push({ value: c.id, label: c.name, disabled: false });
  const own = itemCycleId ? g.ended.find((c) => c.id === itemCycleId) : undefined;
  if (own) out.push({ value: own.id, label: `${own.name} (berakhir)`, disabled: true });
  return out;
}

/** "Sprint 12": the targets a cycle's open tasks can move to (running or upcoming, never itself). */
export function carryOverTargets(cycles: Iterable<Cycle>, today: string, fromId: string): Cycle[] {
  const g = groupCycles(cycles, today);
  return [...g.current, ...g.upcoming].filter((c) => c.id !== fromId);
}

/** cycles.CycleProgress (GET /api/projects/{id}/progress), the burndown's current in its default metric. */
export interface CycleProgress {
  cycle_id: string;
  metric: "points" | "count";
  scope: number;
  remaining: number;
  done: number;
}

export const metricUnit = (metric: string) => (metric === "points" ? "poin" : "task");

/** The card's bar text: "18 dari 30 poin selesai" / "3 dari 8 task selesai"; nothing in scope: "Belum ada task". */
export function progressText(p: Pick<CycleProgress, "metric" | "scope" | "done">): string {
  if (p.scope <= 0) return "Belum ada task";
  return `${p.done} dari ${p.scope} ${metricUnit(p.metric)} selesai`;
}

export const progressKey = (projectId: string) => ["cycle-progress", projectId] as const;
export const burndownKey = (cycleId: string, metric: string) => ["burndown", cycleId, metric] as const;

// --- the create / edit dialog

export const MAX_CYCLE_NAME = 80;
export const MAX_CYCLE_GOAL = 500;
export const MAX_CYCLE_DAYS = 60;

export interface CycleForm extends CycleDraft {
  goal: string;
}

export type CycleFieldErrors = Partial<Record<"name" | "dates" | "goal" | "form", string>>;

const NAME_ERROR = "Nama siklus 1–80 karakter.";
const LENGTH_ERROR = "Siklus harus 1–60 hari.";
const GOAL_ERROR = "Tujuan siklus maksimal 500 karakter.";
const SAVE_FAILED = "Gagal menyimpan siklus. Coba lagi.";

/** The api's own checks, run before sending (same words as the api). */
export function validateCycleDraft(f: CycleForm): CycleFieldErrors {
  const name = [...f.name.trim()].length;
  if (name < 1 || name > MAX_CYCLE_NAME) return { name: NAME_ERROR };
  if (!f.start_date || !f.end_date) return { dates: "Isi tanggal mulai dan selesai." };
  const days = cycleLength(f.start_date, f.end_date);
  if (!(days >= 1 && days <= MAX_CYCLE_DAYS)) return { dates: LENGTH_ERROR };
  if ([...f.goal.trim()].length > MAX_CYCLE_GOAL) return { goal: GOAL_ERROR };
  return {};
}

/** Where an api refusal shows: overlap and length under the dates, name and goal under theirs, the rest above the buttons. */
export function cycleErrorText(err: unknown): CycleFieldErrors {
  if (isProjectBusy(err)) return { form: err.message };
  if (!(err instanceof ApiError) || err.code === "timeout" || err.code === "network" || err.status >= 500) return { form: SAVE_FAILED };
  switch (err.code) {
    case "cycle_overlap":
    case "invalid_cycle":
    case "invalid_cycle_date":
      return { dates: err.message };
    case "invalid_cycle_name":
      return { name: err.message };
    case "invalid_cycle_goal":
      return { goal: err.message };
    default:
      return { form: err.message };
  }
}
