// Analitik (spec §5.5, plan 3a T15): the answers of GET /api/projects/{id}/analytics and
// GET /api/analytics/overview, the range and the request the URL asks for, and the two queries.
// The numbers are not realtime (G13): TanStack Query, never the project store (R26).

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, apiFetch } from "./api";
import { cycleLength } from "./cycles";
import { isDate, isFilterActive, type FilterSpecV1 } from "./filter";
import type { StatusCategory } from "./types";
import { addDays, formatDayMonth, formatDayMonthYear } from "./wib";

// --- api shapes

export type AnalyticsBucket = "day" | "week";

interface RangeOut {
  from: string;
  to: string;
  bucket: AnalyticsBucket;
}
export interface SeriesPoint {
  /** First day of the bucket; a week's Monday, also when the range starts later. */
  start: string;
  created: number;
  done: number;
  cancelled: number;
}
export interface Velocity {
  metric: "points" | "count";
  /** The latest ended cycles (at most 6), oldest first. */
  cycles: { id: string; name: string; start_date: string; end_date: string; committed: number; completed: number }[];
  /** The mean of the last ≤ 3 of them; null with none. */
  average_last_3: number | null;
}
/** As of now, whatever the range and the filter (lib/progress has the definition). */
export interface ProjectProgress {
  done: number;
  total: number;
  /** Every module by name, then the tasks without one (module_id null) when there are any. */
  modules: { module_id: string | null; name: string; done: number; total: number }[];
}
export interface ProjectAnalytics {
  range: RangeOut;
  generated_at: string;
  totals: { open: number; overdue: number; created: number; done: number; cancelled: number };
  by_category: { category: StatusCategory; count: number }[];
  by_status: { status_id: string; name: string; category: StatusCategory; count: number }[];
  /** `done`: finished in the range, for tasks assigned to the person now. Rows with nothing to show are left out. */
  by_assignee: { user_id: string | null; name: string; open: number; open_points: number; done: number }[];
  by_label: { label_id: string; name: string; color: string; open: number }[];
  created_vs_done: SeriesPoint[];
  velocity: Velocity;
  /** Absent from an api before the progress change. */
  progress?: ProjectProgress;
}
export interface OverviewProject {
  id: string;
  key: string;
  name: string;
  emoji: string;
  open: number;
  overdue: number;
  created: number;
  done: number;
  /** Done and all tasks now; absent from an api before the progress change. */
  progress_done?: number;
  progress_total?: number;
}
export interface OverviewAnalytics {
  range: RangeOut;
  generated_at: string;
  totals: { open: number; overdue: number; created: number; done: number; progress_done?: number; progress_total?: number };
  projects: OverviewProject[];
}

/**
 * Nothing to analyse: no task on the board, nothing created, finished or cancelled in the range, and no ended
 * cycle. Velocity ignores the filter (R10): under one it cannot say that something matched.
 */
export function isEmptyReport(r: ProjectAnalytics, filtered: boolean): boolean {
  const t = r.totals;
  return t.open + t.created + t.done + t.cancelled === 0 && r.by_category.every((c) => c.count === 0) && (filtered || r.velocity.cycles.length === 0);
}

// --- range and bucket in the URL

/** The longest range the api answers (G55). */
export const MAX_RANGE_DAYS = 366;
/** The api's own default bucket is a day up to this many days, then a week. */
const MAX_DAY_BUCKET_DAYS = 31;

export const RANGE_PRESETS = [
  { id: "30", label: "30 hari terakhir", days: 30 },
  { id: "90", label: "90 hari", days: 90 },
  { id: "180", label: "180 hari", days: 180 },
  { id: "365", label: "12 bulan", days: 365 },
] as const;
export const DEFAULT_PRESET = "90";

export interface AnalyticsRange {
  from: string;
  to: string;
  /** A RANGE_PRESETS id, or "custom". */
  preset: string;
}

/** `range=<preset>` or `from=&to=`, both dates included; anything the api would refuse is the default 90 days up to today. */
export function rangeFromSearch(params: URLSearchParams, today: string): AnalyticsRange {
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  if (customRangeError(from, to) === null) return { from, to, preset: "custom" };
  const p = RANGE_PRESETS.find((x) => x.id === params.get("range")) ?? RANGE_PRESETS.find((x) => x.id === DEFAULT_PRESET)!;
  return { from: addDays(today, 1 - p.days), to: today, preset: p.id };
}

/** A copy of `base` asking for this range; the default one needs no param. */
export function rangeToSearch(base: URLSearchParams, range: { preset: string } | { from: string; to: string }): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of ["range", "from", "to"]) out.delete(k);
  if ("preset" in range) {
    if (range.preset !== DEFAULT_PRESET) out.set("range", range.preset);
  } else {
    out.set("from", range.from);
    out.set("to", range.to);
  }
  return out;
}

/** What is wrong with a range typed by hand, or null. */
export function customRangeError(from: string, to: string): string | null {
  if (!isDate(from) || !isDate(to)) return "Isi kedua tanggal.";
  if (from > to) return "Tanggal awal harus sebelum atau sama dengan tanggal akhir.";
  return cycleLength(from, to) > MAX_RANGE_DAYS ? `Rentang maksimal ${MAX_RANGE_DAYS} hari.` : null;
}

export function bucketFromSearch(params: URLSearchParams): AnalyticsBucket | null {
  const b = params.get("bucket");
  return b === "day" || b === "week" ? b : null;
}

/** The bucket the api picks when none is asked. */
export const defaultBucket = (r: { from: string; to: string }): AnalyticsBucket => (cycleLength(r.from, r.to) > MAX_DAY_BUCKET_DAYS ? "week" : "day");

// --- words and numbers

/** "5 Jan 2026", "2–6 Des 2026", "5 Jan – 1 Feb 2026", "20 Des 2025 – 1 Feb 2026". */
export function datesText(from: string, to: string): string {
  if (from === to) return formatDayMonthYear(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${formatDayMonthYear(to)}`;
  return `${from.slice(0, 4) === to.slice(0, 4) ? formatDayMonth(from) : formatDayMonthYear(from)} – ${formatDayMonthYear(to)}`;
}

/** What the numbers of a range are captioned with: "90 hari terakhir", or the dates of a custom one. */
export function rangeCaption(r: AnalyticsRange): string {
  const p = RANGE_PRESETS.find((x) => x.id === r.preset);
  return p ? (p.label.endsWith("terakhir") ? p.label : `${p.label} terakhir`) : datesText(r.from, r.to);
}

/** The days of a bucket that lie in the range, as text. */
export function bucketText(start: string, bucket: AnalyticsBucket, range: { from: string; to: string }): string {
  if (bucket === "day") return formatDayMonthYear(start);
  const end = addDays(start, 6);
  return datesText(start < range.from ? range.from : start, end > range.to ? range.to : end);
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** "10.42" in WIB. */
export const clockText = (at: string) => clock.format(new Date(at)).replace(":", ".");
export const updatedText = (at: string) => `Diperbarui ${clockText(at)}`;

// --- rows of the bar charts

export interface BarRow {
  key: string;
  label: string;
  value: number;
  /** A label's own colour: only ever a 10 px dot beside the name. */
  dot?: string;
  /** The bar's colour token; --chart-1 without one. */
  token?: string;
  /** A closed category: muted, Dibatalkan also hatched. */
  muted?: boolean;
  hatched?: boolean;
  /** Said in the readout after the value. */
  detail?: string;
  /** How many rows "Lainnya" stands for. */
  rest?: number;
}

/** The first `n` rows, the others added up in one row named `other`. */
export function topN(rows: readonly BarRow[], n: number, other: string): BarRow[] {
  if (rows.length <= n) return [...rows];
  const rest = rows.slice(n);
  return [...rows.slice(0, n), { key: "other", label: other, value: rest.reduce((sum, r) => sum + r.value, 0), rest: rest.length }];
}

// --- requests

/** The filter as the api reads it: only what is set. An Intake state never narrows these numbers (spec §5.5). */
function filterParam(spec: FilterSpecV1): string | null {
  if (!isFilterActive(spec)) return null;
  const filters: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(spec.filters)) {
    if (k === "intake_states" || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (k !== "q") filters[k] = v;
    else if ((v as string).trim()) filters.q = (v as string).trim();
  }
  return JSON.stringify({ v: 1, filters });
}

/** A saved view is sent as its filter (what the URL holds), never as `sv`: the api refuses the two together. */
export function analyticsPath(projectId: string, range: { from: string; to: string }, bucket: AnalyticsBucket | null, spec: FilterSpecV1): string {
  const q = new URLSearchParams({ from: range.from, to: range.to });
  if (bucket) q.set("bucket", bucket);
  const filter = filterParam(spec);
  if (filter) q.set("filter", filter);
  return `/api/projects/${encodeURIComponent(projectId)}/analytics?${q}`;
}

export function overviewPath(range: { from: string; to: string }): string {
  return `/api/analytics/overview?${new URLSearchParams({ from: range.from, to: range.to })}`;
}

/** A report with what was asked for it: the captions stay true while older numbers are still on screen. */
export interface Loaded<T> {
  report: T;
  range: AnalyticsRange;
  filtered: boolean;
}
interface Request {
  path: string;
  key: readonly unknown[];
  range: AnalyticsRange;
  filtered: boolean;
}

export const REQUEST_DEBOUNCE_MS = 400;
/** Past this age the numbers are fetched again when the tab gets the focus back (G13). */
const STALE_MS = 60_000;
/** The api answers within 12 s (2 s for a free slot, 10 s of work). */
const TIMEOUT_MS = 20_000;

export interface AnalyticsQuery<T> {
  /** The newest numbers there are, also while others load or after a failure. */
  data: Loaded<T> | null;
  error: unknown;
  /** The numbers on screen are not (yet) what the toolbar asks for. */
  updating: boolean;
  fetching: boolean;
  reload: () => void;
}

/**
 * One query per request (path), so an answer that comes late never replaces a newer one. The first request
 * goes out at once, a changed filter or range once it has settled for 400 ms. The last numbers stay until the
 * next ones are there: TanStack's own keepPreviousData drops them when the new request fails.
 */
function useReport<T>(req: Request): AnalyticsQuery<T> {
  const [settled, setSettled] = useState(req);
  useEffect(() => {
    if (req.path === settled.path) return;
    const t = setTimeout(() => setSettled(req), REQUEST_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `req` is new with every render; a render in between must not start the wait over
  }, [req.path, settled.path]);
  const q = useQuery({
    queryKey: settled.key,
    queryFn: async ({ signal }): Promise<Loaded<T>> => ({
      report: await apiFetch<T>(settled.path, { signal, timeoutMs: TIMEOUT_MS }),
      range: settled.range,
      filtered: settled.filtered,
    }),
    staleTime: STALE_MS,
    refetchOnWindowFocus: true,
    // One more try for what passes by itself (503: more than four people at once); a 4xx is final, and after
    // our own timeout the reader has waited long enough.
    retry: (n, err) => !(err instanceof ApiError && ((err.status >= 400 && err.status < 500) || err.code === "timeout")) && n < 1,
    retryDelay: 1_000,
  });
  const [last, setLast] = useState<Loaded<T> | null>(null);
  if (q.data && q.data !== last) setLast(q.data);
  const behind = req.path !== settled.path;
  return {
    data: q.data ?? last,
    error: q.isError && !behind ? q.error : null,
    updating: behind || (q.data === undefined && q.isFetching),
    fetching: q.isFetching,
    reload: () => void q.refetch(),
  };
}

/** The project's numbers for a range, a bucket and the board's filter. Mount it once per project (its last numbers are the project's). */
export function useProjectAnalytics(projectId: string, range: AnalyticsRange, asked: AnalyticsBucket | null, spec: FilterSpecV1): AnalyticsQuery<ProjectAnalytics> {
  // Asking for the default bucket by name is the same request as not asking.
  const bucket = asked === defaultBucket(range) ? null : asked;
  return useReport<ProjectAnalytics>({
    path: analyticsPath(projectId, range, bucket, spec),
    key: ["analytics", projectId, range.from, range.to, bucket, filterParam(spec)],
    range,
    filtered: isFilterActive(spec),
  });
}

/** Every visible project's numbers. */
export function useOverviewAnalytics(range: AnalyticsRange): AnalyticsQuery<OverviewAnalytics> {
  return useReport<OverviewAnalytics>({ path: overviewPath(range), key: ["analytics", "overview", range.from, range.to], range, filtered: false });
}
