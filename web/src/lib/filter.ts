// Board and List filter, format v1 (spec §5.7), extended for Fase 2 (spec
// §5.9): every new field is optional and an absent or empty field does not
// filter, so v1 keeps its meaning. Saved Views store this exact shape. The api
// evaluates the same spec in api/internal/filter (Match); both pass the shared
// vectors in api/internal/filter/testdata/cases.json.

import { PRIORITY_LABEL, TYPE_NAME } from "./board";
import { addDays, formatDayMonth, formatDayMonthYear } from "./wib";
import type { Cycle, Item, ItemType, Priority, StatusCategory } from "./types";

/** `due` / `start`: a preset, or a range of WIB dates (YYYY-MM-DD, inclusive, one side may be empty). */
export interface DateFilter {
  /** overdue (due only) | today | this_week | none. A preset wins over a range. */
  preset?: string;
  from?: string;
  to?: string;
}

export interface FilterSpecV1 {
  v: 1;
  filters: {
    /** Member ids, plus "me" (the signed-in user) and "none" (no assignee). */
    assignee_ids: string[];
    label_ids: string[];
    type: ItemType[];
    priority: Priority[];
    /** Free text, matched trimmed and case-insensitively against the key and the title. */
    q: string;
    // Fase 2 (spec §5.9); absent when they do not filter.
    status_ids?: string[];
    categories?: StatusCategory[];
    /** Cycle ids, plus "current" (the running cycle) and "none". */
    cycle_ids?: string[];
    /** Module ids, plus "none"; an item matches when any of its modules is listed. */
    module_ids?: string[];
    due?: DateFilter;
    start?: DateFilter;
    /** "with": the requester has an email; "without": the others. Any other value does not filter. */
    requester?: string;
    /** Empty: board items only. The Intake page fills it from its tab (ruling F14); the board never offers it. */
    intake_states?: string[];
  };
}

type Filters = FilterSpecV1["filters"];

export const EMPTY_FILTER: FilterSpecV1 = Object.freeze({
  v: 1,
  filters: Object.freeze({ assignee_ids: [], label_ids: [], type: [], priority: [], q: "" }),
}) as FilterSpecV1;

export const ASSIGNEE_ME = "me";
export const ASSIGNEE_NONE = "none";
/** cycle_ids / module_ids: the item has none. */
export const FILTER_NONE = "none";
export const CYCLE_CURRENT = "current";

export const FILTER_TYPES: readonly ItemType[] = ["task", "bug", "feature"];
export const FILTER_PRIORITIES: readonly Priority[] = ["urgent", "high", "medium", "low", "none"];
export const FILTER_CATEGORIES: readonly StatusCategory[] = ["backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"];
export const DUE_PRESETS = ["overdue", "today", "this_week", "none"] as const;
export const START_PRESETS = ["today", "this_week", "none"] as const;
export const REQUESTER_VALUES = ["with", "without"] as const;

/** Size caps of the api's Parse (ruling F33): entries per list, characters (code points) of q. */
export const MAX_LIST = 100;
export const MAX_Q = 200;

export interface MatchCtx {
  meId: string;
  /** Today's WIB date, YYYY-MM-DD (todayWIB()). */
  today: string;
  /** The project's running cycle, null when none runs ("current" then matches nothing). */
  currentCycleId: string | null;
  /** The project's status ids and their category; a status missing from it (deleted) has none. */
  category: ReadonlyMap<string, StatusCategory>;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);

/**
 * A stored or received spec in the shape matches() reads, or null when it is
 * not a v1 spec (a newer version may mean something else; the api's Decode
 * rejects it too). Lenient like the api's Decode: absent or null fields do not
 * filter, unknown fields are ignored, unknown values are kept (they match
 * nothing, or do not filter for presets and requester).
 */
export function normalizeFilter(raw: unknown): FilterSpecV1 | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const f = isObject(raw.filters) ? raw.filters : {};
  const out: Filters = {
    assignee_ids: strings(f.assignee_ids),
    label_ids: strings(f.label_ids),
    type: strings(f.type) as ItemType[],
    priority: strings(f.priority) as Priority[],
    q: typeof f.q === "string" ? f.q : "",
  };
  const list = (key: "status_ids" | "categories" | "cycle_ids" | "module_ids" | "intake_states") => {
    const v = strings(f[key]);
    if (v.length) (out as Record<string, unknown>)[key] = v;
  };
  list("status_ids");
  list("categories");
  list("cycle_ids");
  list("module_ids");
  list("intake_states");
  for (const key of ["due", "start"] as const) {
    const d = f[key];
    if (!isObject(d)) continue;
    const date: DateFilter = {};
    for (const k of ["preset", "from", "to"] as const) if (typeof d[k] === "string") date[k] = d[k];
    out[key] = date;
  }
  if (typeof f.requester === "string" && f.requester) out.requester = f.requester;
  return { v: 1, filters: out };
}

/** A real calendar date written YYYY-MM-DD (what Go's time.Parse(time.DateOnly) accepts). */
export function isDate(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Monday and Sunday (YYYY-MM-DD) of the week of `today`. */
function weekOf(today: string): { from: string; to: string } {
  const sinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const from = addDays(today, -sinceMonday);
  return { from, to: addDays(from, 6) };
}

const dateEmpty = (d: DateFilter | undefined) => !d || (!d.preset && !d.from && !d.to);

/** One due (isDue) or start filter against the item's date; `closed`: its category is done or cancelled. */
function matchDate(date: string | null | undefined, d: DateFilter | undefined, today: string, isDue: boolean, closed: boolean): boolean {
  if (!d || dateEmpty(d)) return true;
  switch (d.preset ?? "") {
    case "":
      break; // a range, below
    case "none":
      return !date;
    case "today":
      return !!date && date === today;
    case "this_week": {
      if (!date) return false;
      const w = weekOf(today);
      return w.from <= date && date <= w.to;
    }
    case "overdue":
      // Not a start preset: does not filter. A status missing from the ctx counts as not closed (ruling F33).
      return isDue ? !!date && date < today && !closed : true;
    default:
      return true; // a preset of a newer version: filtered less, never wrongly
  }
  const from = isDate(d.from) ? d.from : "";
  const to = isDate(d.to) ? d.to : "";
  if (!from && !to) return true;
  if (!date) return false;
  return (!from || from <= date) && (!to || date <= to);
}

function matchIntake(item: Item, states: string[] | undefined): boolean {
  if (!states?.length) return !item.archived_at && (item.intake_state == null || item.intake_state === "accepted");
  return item.intake_state != null && states.includes(item.intake_state);
}

function matchCycle(cycle: string | null | undefined, want: string[], current: string | null): boolean {
  return want.some((w) =>
    w === FILTER_NONE ? !cycle : w === CYCLE_CURRENT ? current !== null && !!cycle && cycle === current : !!cycle && cycle === w,
  );
}

function matchModules(have: string[] | undefined, want: string[]): boolean {
  if (!have?.length) return want.includes(FILTER_NONE);
  return have.some((id) => want.includes(id));
}

/**
 * True when the item passes every non-empty field (AND), each field matching
 * any of its values (OR). The same semantics as filter.Match in the api, pinned
 * by api/internal/filter/testdata/cases.json:
 * - ids compare as strings: an id that no longer exists matches nothing;
 * - q: trimmed and lowercased, a substring of the key or of the title (each on
 *   its own). toLowerCase differs from Go's strings.ToLower on "İ" and a
 *   word-final "Σ" (ruling F19; no vector);
 * - categories: the category of the item's status in ctx.category;
 * - cycle_ids "current": ctx.currentCycleId, never matching when none runs;
 * - due/start: presets on ctx.today (this_week = Monday–Sunday; overdue = a due
 *   date before today and a category other than done/cancelled, a status
 *   missing from the ctx counting as not closed); ranges inclusive, one side
 *   may be empty, a malformed side is open, an item without the date never
 *   matches; a preset wins over a range; an unknown preset does not filter;
 * - requester "with": the requester has an email; other values do not filter;
 * - intake_states empty: board items only (not archived, intake_state null or
 *   accepted); otherwise the items whose intake_state is listed.
 * Absent or null fields do not filter (see normalizeFilter for raw specs).
 */
export function matches(item: Item, spec: FilterSpecV1, ctx: MatchCtx): boolean {
  const f = spec.filters;
  if (!matchIntake(item, f.intake_states)) return false;
  const type = f.type ?? [];
  if (type.length && !type.includes(item.type)) return false;
  const priority = f.priority ?? [];
  if (priority.length && !priority.includes(item.priority)) return false;
  const labels = f.label_ids ?? [];
  if (labels.length && !item.label_ids.some((id) => labels.includes(id))) return false;
  const assignees = f.assignee_ids ?? [];
  if (assignees.length) {
    const hit = assignees.some((a) =>
      a === ASSIGNEE_NONE ? item.assignee_ids.length === 0 : item.assignee_ids.includes(a === ASSIGNEE_ME ? ctx.meId : a),
    );
    if (!hit) return false;
  }
  const q = (f.q ?? "").trim().toLowerCase();
  if (q && !item.key.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q)) return false;
  if (f.status_ids?.length && !f.status_ids.includes(item.status_id)) return false;
  const category = ctx.category.get(item.status_id);
  if (f.categories?.length && (!category || !f.categories.includes(category))) return false;
  if (f.cycle_ids?.length && !matchCycle(item.cycle_id, f.cycle_ids, ctx.currentCycleId)) return false;
  if (f.module_ids?.length && !matchModules(item.module_ids, f.module_ids)) return false;
  const closed = category === "done" || category === "cancelled";
  if (!matchDate(item.due_date, f.due, ctx.today, true, closed)) return false;
  if (!matchDate(item.start_date, f.start, ctx.today, false, closed)) return false;
  if (f.requester === "with" || f.requester === "without") {
    if (!!item.requester?.email !== (f.requester === "with")) return false;
  }
  return true;
}

/** The running cycle on `today` (WIB): start_date <= today <= end_date. Cycles of a project never overlap. */
export function runningCycleId(cycles: Iterable<Cycle>, today: string): string | null {
  for (const c of cycles) if (c.start_date <= today && today <= c.end_date) return c.id;
  return null;
}

export function isFilterActive(spec: FilterSpecV1): boolean {
  return activeFilterCount(spec) > 0;
}

/** Non-empty fields; the text box counts as one. intake_states is the Intake tab, not a filter the user set. */
export function activeFilterCount(spec: FilterSpecV1): number {
  const f = spec.filters;
  const n = (x: readonly unknown[] | undefined) => (x?.length ? 1 : 0);
  return (
    n(f.assignee_ids) +
    n(f.label_ids) +
    n(f.type) +
    n(f.priority) +
    ((f.q ?? "").trim() ? 1 : 0) +
    n(f.status_ids) +
    n(f.categories) +
    n(f.cycle_ids) +
    n(f.module_ids) +
    (dateEmpty(f.due) ? 0 : 1) +
    (dateEmpty(f.start) ? 0 : 1) +
    (f.requester ? 1 : 0)
  );
}

/**
 * The items that match, as a Map in the same order. Without a filter the same
 * Map comes back: the board store holds board items only, which an empty spec
 * matches anyway. An Intake tab (intake_states) always filters.
 */
export function filterItems(items: Map<string, Item>, spec: FilterSpecV1, ctx: MatchCtx): Map<string, Item> {
  if (!isFilterActive(spec) && !spec.filters.intake_states?.length) return items;
  const out = new Map<string, Item>();
  for (const [id, it] of items) if (matches(it, spec, ctx)) out.set(id, it);
  return out;
}

/**
 * Same ids pointing at the same item objects, in the same order. Lets the page
 * keep the previous filtered Map when a keystroke does not change the result,
 * so the board's columns and cards do not re-render.
 */
export function sameEntries(a: Map<string, Item>, b: Map<string, Item>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const ib = b.entries();
  for (const [id, it] of a) {
    const next = ib.next().value as [string, Item];
    if (next[0] !== id || next[1] !== it) return false;
  }
  return true;
}

// --- URL ---------------------------------------------------------------------

const PARAM = {
  assignee: "assignee",
  label: "label",
  type: "type",
  priority: "priority",
  q: "q",
  status: "status",
  category: "category",
  cycle: "cycle",
  module: "module",
  due: "due",
  start: "start",
  requester: "requester",
} as const;

function list(params: URLSearchParams, name: string): string[] {
  const out: string[] = [];
  for (const raw of params.getAll(name)) {
    for (const v of raw.split(",")) {
      const t = v.trim();
      if (t && !out.includes(t)) out.push(t);
      if (out.length === MAX_LIST) return out;
    }
  }
  return out;
}

function only<T extends string>(values: string[], allowed: readonly T[]): T[] {
  return values.filter((v): v is T => (allowed as readonly string[]).includes(v));
}

/** `overdue` / `today` / `this_week` / `none`, or `2026-12-01..2026-12-31` (one side may be empty). Anything else: no filter. */
function dateParam(value: string | null, presets: readonly string[]): DateFilter | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (presets.includes(v)) return { preset: v };
  const m = /^([^.]*)\.\.([^.]*)$/.exec(v);
  if (!m) return undefined;
  const [, from, to] = m;
  if ((from && !isDate(from)) || (to && !isDate(to)) || (!from && !to) || (from && to && from > to)) return undefined;
  const out: DateFilter = {};
  if (from) out.from = from;
  if (to) out.to = to;
  return out;
}

function dateText(d: DateFilter | undefined): string {
  if (!d || dateEmpty(d)) return "";
  return d.preset ? d.preset : `${d.from ?? ""}..${d.to ?? ""}`;
}

/** At most MAX_Q code points (a surrogate pair is never cut). */
function capQ(q: string): string {
  const chars = [...q];
  return chars.length > MAX_Q ? chars.slice(0, MAX_Q).join("") : q;
}

/**
 * `?assignee=me,<uuid>&label=<id>&type=bug&priority=high,urgent&q=login&status=<id>&category=done&cycle=current,<uuid>,none
 * &module=<id>,none&due=overdue|2026-12-01..2026-12-31&start=this_week&requester=with` → spec. Only forms the api's Parse
 * accepts come out (unknown types, priorities, categories, presets and requester values, malformed or reversed ranges
 * are dropped); each list keeps at most 100 entries and q at most 200 characters (ruling F33).
 */
export function filterFromSearch(params: URLSearchParams): FilterSpecV1 {
  const f: Filters = {
    assignee_ids: list(params, PARAM.assignee),
    label_ids: list(params, PARAM.label),
    type: only(list(params, PARAM.type), FILTER_TYPES),
    priority: only(list(params, PARAM.priority), FILTER_PRIORITIES),
    q: capQ(params.get(PARAM.q) ?? ""),
  };
  const status = list(params, PARAM.status);
  if (status.length) f.status_ids = status;
  const categories = only(list(params, PARAM.category), FILTER_CATEGORIES);
  if (categories.length) f.categories = categories;
  const cycles = list(params, PARAM.cycle);
  if (cycles.length) f.cycle_ids = cycles;
  const modules = list(params, PARAM.module);
  if (modules.length) f.module_ids = modules;
  const due = dateParam(params.get(PARAM.due), DUE_PRESETS);
  if (due) f.due = due;
  const start = dateParam(params.get(PARAM.start), START_PRESETS);
  if (start) f.start = start;
  const requester = params.get(PARAM.requester)?.trim();
  if (requester && (REQUESTER_VALUES as readonly string[]).includes(requester)) f.requester = requester;
  return { v: 1, filters: f };
}

/** A copy of `base` with the filter params replaced by `spec`'s (q trimmed); other params (view, item) are kept. */
export function filterToSearch(spec: FilterSpecV1, base: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  const f = spec.filters;
  const set = (name: string, values: readonly string[] | string | undefined) => {
    const text = typeof values === "string" ? values : (values ?? []).join(",");
    if (text) out.set(name, text);
    else out.delete(name);
  };
  set(PARAM.assignee, f.assignee_ids);
  set(PARAM.label, f.label_ids);
  set(PARAM.type, f.type);
  set(PARAM.priority, f.priority);
  set(PARAM.q, (f.q ?? "").trim());
  set(PARAM.status, f.status_ids);
  set(PARAM.category, f.categories);
  set(PARAM.cycle, f.cycle_ids);
  set(PARAM.module, f.module_ids);
  set(PARAM.due, dateText(f.due));
  set(PARAM.start, dateText(f.start));
  set(PARAM.requester, f.requester);
  return out;
}

/** `params.toString()` with commas left readable (`priority=high,urgent`). */
export function searchString(params: URLSearchParams): string {
  return params.toString().replace(/%2C/gi, ",");
}

function sameWith(a: FilterSpecV1, b: FilterSpecV1, eq: (p: readonly string[], q: readonly string[]) => boolean): boolean {
  const x = a.filters;
  const y = b.filters;
  const l = (p: readonly string[] | undefined, q: readonly string[] | undefined) => eq(p ?? [], q ?? []);
  return (
    l(x.assignee_ids, y.assignee_ids) &&
    l(x.label_ids, y.label_ids) &&
    l(x.type, y.type) &&
    l(x.priority, y.priority) &&
    (x.q ?? "") === (y.q ?? "") &&
    l(x.status_ids, y.status_ids) &&
    l(x.categories, y.categories) &&
    l(x.cycle_ids, y.cycle_ids) &&
    l(x.module_ids, y.module_ids) &&
    dateText(x.due) === dateText(y.due) &&
    dateText(x.start) === dateText(y.start) &&
    (x.requester ?? "") === (y.requester ?? "") &&
    l(x.intake_states, y.intake_states)
  );
}

/** Same filter? (Order inside a field does not matter for the result, but it does for the URL, so compare as written.) */
export function sameFilter(a: FilterSpecV1, b: FilterSpecV1): boolean {
  return sameWith(a, b, (p, q) => p.length === q.length && p.every((v, i) => v === q[i]));
}

/** Same filter, each field compared as a set (the same values in any order). */
export function sameFilterIgnoringOrder(a: FilterSpecV1, b: FilterSpecV1): boolean {
  // Repeats do not count either: a stored list may hold the same id twice.
  return sameWith(a, b, (p, q) => p.every((v) => q.includes(v)) && q.every((v) => p.includes(v)));
}

// --- Updates -----------------------------------------------------------------

/**
 * What a filter control writes: a whole filter (Hapus filter), or a change to
 * the latest filter written. The URL reaches the bars a render later (a
 * transition), so a control that built a whole filter from what it rendered
 * would drop a change made in between (a label ticked, then text typed at once).
 */
export type FilterUpdate = FilterSpecV1 | ((latest: FilterSpecV1) => FilterSpecV1);

export function applyFilterUpdate(latest: FilterSpecV1, update: FilterUpdate): FilterSpecV1 {
  return typeof update === "function" ? update(latest) : update;
}

/** The search params after `update`, composed on the filter `current` holds; other params (view, item) are kept. */
export function nextFilterSearch(current: URLSearchParams, update: FilterUpdate): URLSearchParams {
  return filterToSearch(applyFilterUpdate(filterFromSearch(current), update), current);
}

/** `values` with `value` in (appended when new) or out; the order of the others is kept. */
export function toggled<T extends string>(values: readonly T[], value: T, on: boolean): T[] {
  if (on) return values.includes(value) ? [...values] : [...values, value];
  return values.filter((v) => v !== value);
}

/** The fields that hold a list of values. */
export type ListField = "assignee_ids" | "label_ids" | "type" | "priority" | "status_ids" | "categories" | "cycle_ids" | "module_ids";

const V1_LISTS: readonly ListField[] = ["assignee_ids", "label_ids", "type", "priority"];

/** `filters` with one value of one list field ticked or unticked. A Fase 2 field without values is left out (as the api writes it). */
export function toggleField(filters: Filters, field: ListField, value: string, on: boolean): Filters {
  const next = toggled<string>(filters[field] ?? [], value, on);
  const out = { ...filters, [field]: next } as Filters;
  if (!next.length && !V1_LISTS.includes(field)) delete out[field];
  return out;
}

/** `filters` with `field` (a date or the requester) set, or left out when `value` does not filter. */
export function setField<K extends "due" | "start" | "requester">(filters: Filters, field: K, value: Filters[K] | undefined): Filters {
  const out = { ...filters };
  const empty = value === undefined || value === "" || (typeof value === "object" && dateEmpty(value));
  if (empty) delete out[field];
  else out[field] = value;
  return out;
}

// --- Chips -------------------------------------------------------------------

/** Names of what the ids point at (a missing id was deleted). */
export interface ChipLookup {
  members: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
  statuses: ReadonlyMap<string, string>;
  cycles: ReadonlyMap<string, string>;
  modules: ReadonlyMap<string, string>;
}

export type ChipField = ListField | "due" | "start" | "requester";

/** One active filter value, removable on its own. */
export interface FilterChip {
  field: ChipField;
  /** The list value; "" for due, start and requester. */
  value: string;
  /** The visible text, e.g. "Label: Pembayaran" or "Label terhapus". */
  label: string;
  /** An id that no longer exists (it matches nothing). */
  deleted: boolean;
}

export const CATEGORY_NAME: Record<StatusCategory, string> = {
  backlog: "Backlog",
  unstarted: "Belum dimulai",
  started: "Sedang dikerjakan",
  review: "Review",
  awaiting_confirmation: "Menunggu konfirmasi",
  done: "Selesai",
  cancelled: "Dibatalkan",
};
export const DUE_PRESET_NAME: Record<(typeof DUE_PRESETS)[number], string> = {
  overdue: "Terlambat",
  today: "Hari ini",
  this_week: "Minggu ini",
  none: "Tanpa tenggat",
};
export const START_PRESET_NAME: Record<(typeof START_PRESETS)[number], string> = {
  today: "Hari ini",
  this_week: "Minggu ini",
  none: "Tanpa tanggal mulai",
};
export const REQUESTER_NAME: Record<(typeof REQUESTER_VALUES)[number], string> = { with: "Ada pemohon", without: "Tanpa pemohon" };

/** "1 Des – 31 Des 2026", "mulai 1 Des 2026", "sampai 31 Des 2026". */
export function rangeText(d: DateFilter): string {
  const from = isDate(d.from) ? d.from : "";
  const to = isDate(d.to) ? d.to : "";
  if (from && to) return `${from.slice(0, 4) === to.slice(0, 4) ? formatDayMonth(from) : formatDayMonthYear(from)} – ${formatDayMonthYear(to)}`;
  if (from) return `mulai ${formatDayMonthYear(from)}`;
  if (to) return `sampai ${formatDayMonthYear(to)}`;
  return "";
}

function dateChipText(d: DateFilter, names: Record<string, string>): string {
  if (d.preset) return names[d.preset] ?? d.preset;
  return rangeText(d);
}

/** Every active filter value as a chip, in toolbar order (the search text has its own box and no chip). */
export function filterChips(spec: FilterSpecV1, known: ChipLookup): FilterChip[] {
  const f = spec.filters;
  const out: FilterChip[] = [];
  const add = (field: ChipField, value: string, label: string, deleted = false) => out.push({ field, value, label, deleted });
  const ids = (field: ListField, values: readonly string[] | undefined, names: ReadonlyMap<string, string>, prefix: string, gone: string, special: Record<string, string> = {}) => {
    for (const v of values ?? []) {
      if (special[v]) add(field, v, special[v]);
      else if (names.has(v)) add(field, v, `${prefix}: ${names.get(v)}`);
      else add(field, v, gone, true);
    }
  };
  ids("assignee_ids", f.assignee_ids, known.members, "Penerima", "Anggota terhapus", { [ASSIGNEE_ME]: "Penerima: Saya", [ASSIGNEE_NONE]: "Tanpa penerima" });
  ids("label_ids", f.label_ids, known.labels, "Label", "Label terhapus");
  for (const t of f.type ?? []) add("type", t, `Tipe: ${TYPE_NAME[t] ?? t}`);
  for (const p of f.priority ?? []) add("priority", p, `Prioritas: ${PRIORITY_LABEL[p] ?? p}`);
  ids("status_ids", f.status_ids, known.statuses, "Status", "Status terhapus");
  for (const c of f.categories ?? []) add("categories", c, `Kategori: ${CATEGORY_NAME[c] ?? c}`);
  ids("cycle_ids", f.cycle_ids, known.cycles, "Siklus", "Siklus terhapus", { [CYCLE_CURRENT]: "Siklus berjalan", [FILTER_NONE]: "Tanpa siklus" });
  ids("module_ids", f.module_ids, known.modules, "Modul", "Modul terhapus", { [FILTER_NONE]: "Tanpa modul" });
  // "Tanpa tenggat", "Tanpa tanggal mulai", "Ada pemohon" already name their field: no prefix.
  if (f.due && !dateEmpty(f.due)) add("due", "", f.due.preset === "none" ? DUE_PRESET_NAME.none : `Tenggat: ${dateChipText(f.due, DUE_PRESET_NAME)}`);
  if (f.start && !dateEmpty(f.start))
    add("start", "", f.start.preset === "none" ? START_PRESET_NAME.none : `Tanggal mulai: ${dateChipText(f.start, START_PRESET_NAME)}`);
  if (f.requester) add("requester", "", REQUESTER_NAME[f.requester as "with"] ?? `Pemohon: ${f.requester}`);
  return out;
}

/** `filters` without the value `chip` stands for. */
export function removeChip(filters: Filters, chip: Pick<FilterChip, "field" | "value">): Filters {
  if (chip.field === "due" || chip.field === "start" || chip.field === "requester") return setField(filters, chip.field, undefined);
  return toggleField(filters, chip.field, chip.value, false);
}
