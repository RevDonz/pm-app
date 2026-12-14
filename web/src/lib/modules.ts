// Modules (spec §5.8): groups of tasks per feature or part of the app, many to
// many with the tasks (item.module_ids, absent = none, F3). A module has no
// status: its progress is counted from its tasks on the board (ruling F28), and
// cancelled tasks leave the denominator (the sub-task rule, spec §5.2).

import { useCallback, useSyncExternalStore } from "react";
import { ApiError, isProjectBusy } from "./api";
import type { Item, Module, Status } from "./types";
import { formatDayMonth } from "./wib";

/** One module of GET /api/projects/{id}/progress (cycles.ModuleProgress). */
export interface ModuleProgress {
  module_id: string;
  total: number;
  done: number;
  cancelled: number;
  /** The raw sum, cancelled tasks' points included. */
  points_total: number;
  points_done: number;
  /** Absent from an api before T33's fix round. */
  points_cancelled?: number;
}

type TaskCounts = Pick<ModuleProgress, "total" | "done" | "cancelled">;
type PointCounts = Pick<ModuleProgress, "points_total" | "points_done"> & { points_cancelled: number };

/** "12 dari 20 task selesai" (done of total − cancelled); "Belum ada task"; "Semua dibatalkan". */
export function moduleProgressText(p: TaskCounts): string {
  if (p.total === 0) return "Belum ada task";
  const open = p.total - p.cancelled;
  if (open <= 0) return "Semua dibatalkan";
  return `${p.done} dari ${open} task selesai`;
}

/** The filled part of the progress bar, 0–1. */
export function moduleShare(p: TaskCounts): number {
  const open = p.total - p.cancelled;
  return open > 0 ? Math.min(1, Math.max(0, p.done / open)) : 0;
}

/** "5 dari 8 poin selesai" (the points of cancelled tasks leave the denominator); "Belum ada estimasi poin"; "Semua dibatalkan". */
export function pointsProgressText(p: PointCounts): string {
  if (p.points_total === 0) return "Belum ada estimasi poin";
  const open = p.points_total - p.points_cancelled;
  if (open <= 0) return "Semua dibatalkan";
  return `${p.points_done} dari ${open} poin selesai`;
}

/** The filled part of the points bar, 0–1. */
export function pointsShare(p: PointCounts): number {
  const open = p.points_total - p.points_cancelled;
  return open > 0 ? Math.min(1, Math.max(0, p.points_done / open)) : 0;
}

/** "Target 20 Jan"; given `today`, the year is added when it is not today's ("Target 20 Jan 2027"), like the cycle dates. */
export function targetText(date: string, today?: string): string {
  const year = today && date.slice(0, 4) !== today.slice(0, 4) ? ` ${date.slice(0, 4)}` : "";
  return `Target ${formatDayMonth(date)}${year}`;
}

/** "Mulai 1 Des" with the same year rule. */
export function startText(date: string, today?: string): string {
  const year = today && date.slice(0, 4) !== today.slice(0, 4) ? ` ${date.slice(0, 4)}` : "";
  return `Mulai ${formatDayMonth(date)}${year}`;
}

/**
 * The progress of a module over the given tasks (the store's board items: no
 * archived, intake or deleted task, like the api's ModuleProgress), plus the
 * points of its cancelled tasks.
 */
export function moduleProgressOf(items: Iterable<Item>, statuses: readonly Status[], moduleId: string): TaskCounts & PointCounts {
  const category = new Map(statuses.map((s) => [s.id, s.category]));
  const p = { total: 0, done: 0, cancelled: 0, points_total: 0, points_done: 0, points_cancelled: 0 };
  for (const it of items) {
    if (!it.module_ids?.includes(moduleId)) continue;
    const pts = it.estimate_points ?? 0;
    p.total++;
    p.points_total += pts;
    const c = category.get(it.status_id);
    if (c === "done") {
      p.done++;
      p.points_done += pts;
    } else if (c === "cancelled") {
      p.cancelled++;
      p.points_cancelled += pts;
    }
  }
  return p;
}

/** By name, as the api lists them (case-insensitive; Indonesian collation). */
export function sortModules(list: Iterable<Module>): Module[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, "id", { sensitivity: "base" }) || (a.id < b.id ? -1 : 1));
}

/** `ids` plus `id` once (a PATCH sends the full set, spec §5.8). */
export function withModule(ids: readonly string[] | undefined, id: string): string[] {
  const cur = ids ?? [];
  return cur.includes(id) ? [...cur] : [...cur, id];
}

// --- the create / edit dialog

export const MAX_MODULE_NAME = 80;
export const MAX_MODULE_DESCRIPTION = 2000;

export interface ModuleForm {
  name: string;
  description: string;
  /** "" = no lead */
  lead_user_id: string;
  /** "" = not set */
  start_date: string;
  target_date: string;
}

export type ModuleFieldErrors = Partial<Record<"name" | "description" | "lead" | "dates" | "form", string>>;

/** The JSON of POST /projects/{id}/modules and PATCH /modules/{id}. */
export interface ModuleBody {
  name?: string;
  description?: string | null;
  lead_user_id?: string | null;
  start_date?: string | null;
  target_date?: string | null;
}

/**
 * The request body of the dialog: for a new module the trimmed name and the
 * fields that are set; for `saved`, only what changed, an emptied field as
 * null (an empty object when nothing changed).
 */
export function moduleBody(f: ModuleForm, saved?: Module): ModuleBody {
  const next = {
    name: f.name.trim(),
    description: f.description.trim() || null,
    lead_user_id: f.lead_user_id || null,
    start_date: f.start_date || null,
    target_date: f.target_date || null,
  };
  const body: ModuleBody = {};
  if (!saved) {
    body.name = next.name;
    for (const k of ["description", "lead_user_id", "start_date", "target_date"] as const) if (next[k]) body[k] = next[k];
    return body;
  }
  if (next.name !== saved.name) body.name = next.name;
  for (const k of ["description", "lead_user_id", "start_date", "target_date"] as const) if (next[k] !== (saved[k] ?? null)) body[k] = next[k];
  return body;
}

// The api's own copy (api/internal/modules), checked here before anything is sent.
const NAME_ERROR = "Nama modul 1–80 karakter.";
const DESCRIPTION_ERROR = "Deskripsi modul maksimal 2000 karakter.";
const DATES_ERROR = "Tanggal mulai tidak boleh setelah target.";
const LEAD_ERROR = "Penanggung jawab ini tidak bisa dipilih. Pilih anggota lain.";
const SAVE_FAILED = "Gagal menyimpan modul. Coba lagi.";

export function validateModuleDraft(f: ModuleForm): ModuleFieldErrors {
  const e: ModuleFieldErrors = {};
  const n = [...f.name.trim()].length;
  if (n < 1 || n > MAX_MODULE_NAME) e.name = NAME_ERROR;
  if ([...f.description.trim()].length > MAX_MODULE_DESCRIPTION) e.description = DESCRIPTION_ERROR;
  if (f.start_date && f.target_date && f.start_date > f.target_date) e.dates = DATES_ERROR;
  return e;
}

/** An api error next to the field it is about; the rest (and a lost answer) as a form error. */
export function moduleErrorText(err: unknown): ModuleFieldErrors {
  if (isProjectBusy(err)) return { form: err.message };
  if (!(err instanceof ApiError) || err.code === "timeout" || err.code === "network" || err.status >= 500) return { form: SAVE_FAILED };
  switch (err.code) {
    case "module_name_taken":
    case "invalid_module_name":
      return { name: err.message };
    case "invalid_module_description":
      return { description: err.message };
    case "invalid_module_dates":
    case "invalid_module_date":
      return { dates: err.message };
    case "invalid_module":
      // Only the lead can make a module invalid (not someone who can see the project, or deactivated).
      return { lead: LEAD_ERROR };
    default:
      return { form: err.message };
  }
}

// --- the Daftar's optional "Modul" column: a per-device choice (localStorage), off by default.

const COLUMN_KEY = "pm-list-modules";
const listeners = new Set<() => void>();

function readColumn(): boolean {
  try {
    return localStorage.getItem(COLUMN_KEY) === "1";
  } catch {
    return false; // storage disabled
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key === COLUMN_KEY) fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

/** [shown, set]: whether the Daftar shows the "Modul" column; the same on every page and tab of this device. */
export function useModuleColumn(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, readColumn, () => false);
  const set = useCallback((next: boolean) => {
    try {
      if (next) localStorage.setItem(COLUMN_KEY, "1");
      else localStorage.removeItem(COLUMN_KEY);
    } catch {
      /* storage disabled: the column stays hidden */
    }
    for (const l of listeners) l();
  }, []);
  return [on, set];
}
