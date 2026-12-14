// Jira and Linear CSV imports (spec §5.10): the two requests, the default mappings and the wizard's texts.
// The api (api/internal/importer/csvimport) reads the file and checks everything again; this drives the wizard.

import { ApiError, apiFetch } from "./api";
import { FILE_TOO_LARGE, IMPORT_DEADLINE_MS, PREVIEW_DEADLINE_MS, withDeadline } from "./importRun";
import type { LabelMode } from "./trello";
import type { Member, Status } from "./types";

export type CsvSource = "jira" | "linear";

/** The api's limit per file (csvx.MaxFileBytes). */
export const MAX_CSV_BYTES = 20 * 1024 * 1024;

/** csvx.Warning: `row` is the line in the file, absent for the whole file. */
export interface ImportWarning {
  row?: number;
  code: string;
  message: string;
}
export interface PreviewStatus {
  name: string;
  count: number;
  suggested_status_id: string | null;
  suggested_category: string;
}
export interface PreviewPerson {
  key: string;
  name: string;
  email?: string;
  count: number;
  suggested_user_id: string | null;
}
export interface PreviewName {
  name: string;
  count: number;
  exists: boolean;
}
export interface PreviewCycle {
  name: string;
  start_date: string;
  end_date: string;
  count: number;
  importable: boolean;
}

/** csvimport.PreviewResult. `issues` counts duplicates and archived issues too. */
export interface Preview {
  source: CsvSource;
  issues: number;
  comments: number;
  statuses: PreviewStatus[];
  people: PreviewPerson[];
  labels: PreviewName[];
  modules: PreviewName[];
  cycles: PreviewCycle[];
  duplicates: number;
  /** The part of `duplicates` whose task was deleted since. */
  duplicates_deleted: number;
  warnings: ImportWarning[];
  notes: string[];
}

/** csvimport.Mapping: the keys are the preview's status names and person keys. */
export interface Mapping {
  status_map: Record<string, string>;
  member_map: Record<string, string | null>;
  label_mode: LabelMode;
  create_modules: boolean;
  include_archived: boolean;
  triage_to_intake: boolean;
}

/** csvimport.Result. `skipped`: archived issues left out. */
export interface Result {
  imported_items: number;
  imported_comments: number;
  skipped: number;
  duplicates: number;
  duplicates_deleted: number;
  created_labels: number;
  created_modules: number;
  created_cycles: number;
  warnings: ImportWarning[];
}

// --- requests ----------------------------------------------------------------------

const path = (projectId: string, source: CsvSource) => `/api/projects/${encodeURIComponent(projectId)}/import/${source}`;

/** Reads the file on the server and writes nothing. */
export function previewCsv(projectId: string, source: CsvSource, file: File, signal?: AbortSignal): Promise<Preview> {
  return withDeadline(
    PREVIEW_DEADLINE_MS,
    (s) => apiFetch<Preview>(`${path(projectId, source)}/preview`, { method: "POST", headers: { "Content-Type": "text/csv" }, body: file, signal: s }),
    signal,
  );
}

/** The import: one transaction, so it is either all in or not at all. */
export function runImport(projectId: string, source: CsvSource, file: File, mapping: Mapping): Promise<Result> {
  const form = new FormData();
  form.append("csv", file);
  form.append("mapping", JSON.stringify(mapping));
  return withDeadline(IMPORT_DEADLINE_MS, (signal) => apiFetch<Result>(path(projectId, source), { method: "POST", body: form, signal }));
}

/** Why this file is not worth sending, or null. */
export function checkCsvFile(file: File): string | null {
  if (file.size > MAX_CSV_BYTES) return FILE_TOO_LARGE;
  if (file.size === 0) return "Berkas ini kosong.";
  return null;
}

// --- mappings ----------------------------------------------------------------------
// Status names and person keys come from the file, so one may be called "constructor" or "__proto__": the maps
// have no prototype and are read with Object.hasOwn.

const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** Statuses an import may put tasks in: Menunggu Konfirmasi would mail requesters (the api refuses it). */
export const importTargets = (statuses: Status[]): Status[] =>
  statuses.filter((s) => s.category !== "awaiting_confirmation").sort((a, b) => a.position - b.position);

/** The api's suggestions by status name, without an awaiting_confirmation one; given the project's statuses, only those it still offers. */
export function defaultStatusMap(p: Preview, statuses?: Status[]): Record<string, string> {
  const offered = statuses && new Set(importTargets(statuses).map((s) => s.id));
  const out = dict<string>();
  for (const s of p.statuses) {
    if (!s.suggested_status_id || s.suggested_category === "awaiting_confirmation") continue;
    if (offered && !offered.has(s.suggested_status_id)) continue;
    out[s.name] = s.suggested_status_id;
  }
  return out;
}

/** The api's suggestions by person key, null for "Tidak dipetakan" (also when the member is not offered here). */
export function defaultMemberMap(p: Preview, members: Member[]): Record<string, string | null> {
  const offered = new Set(members.map((m) => m.id));
  const out = dict<string | null>();
  for (const x of p.people) out[x.key] = x.suggested_user_id && offered.has(x.suggested_user_id) ? x.suggested_user_id : null;
  return out;
}

/** Linear's Triage inbox, which can become Intake requests instead of tasks in a status (G49). */
export const isTriage = (p: Preview, name: string): boolean => p.source === "linear" && name.toLowerCase() === "triage";

/** The names that still need a target, in the file's order. */
export function unmappedStatuses(p: Preview, map: Record<string, string>, triageToIntake: boolean): string[] {
  return p.statuses.filter((s) => !(triageToIntake && isTriage(p, s.name)) && !(Object.hasOwn(map, s.name) && map[s.name])).map((s) => s.name);
}

export function allStatusesMapped(p: Preview, map: Record<string, string>, triageToIntake: boolean): boolean {
  return unmappedStatuses(p, map, triageToIntake).length === 0;
}

export function buildMapping(a: {
  statusMap: Record<string, string>;
  memberMap: Record<string, string | null>;
  labelMode: LabelMode;
  createModules: boolean;
  includeArchived: boolean;
  triageToIntake: boolean;
}): Mapping {
  return {
    status_map: a.statusMap,
    member_map: a.memberMap,
    label_mode: a.labelMode,
    create_modules: a.createModules,
    include_archived: a.includeArchived,
    triage_to_intake: a.triageToIntake,
  };
}

// --- texts -------------------------------------------------------------------------

const nf = new Intl.NumberFormat("id-ID");
/** 1240 → "1.240". */
export const num = (n: number): string => nf.format(n);

/** "1.240 issue, 3.122 komentar, 10 sudah pernah diimpor". */
export function reviewText(p: Preview): string {
  const parts = [`${num(p.issues)} issue`, `${num(p.comments)} komentar`];
  if (p.duplicates > 0) parts.push(`${num(p.duplicates)} sudah pernah diimpor`);
  return parts.join(", ");
}

/** Issues of the file that are not in the project yet. Some of Linear's may still be left out (archived ones). */
export const newIssues = (p: Preview): number => Math.max(0, p.issues - p.duplicates);

export const isAllDuplicates = (p: Preview): boolean => p.issues > 0 && newIssues(p) === 0;

/**
 * The start button. The preview does not say how many issues are archived, and only Linear has those: its
 * number is a ceiling and says so.
 */
export const importLabel = (p: Preview): string => `Impor ${p.source === "linear" ? "hingga " : ""}${num(newIssues(p))} task`;

export const ALL_DUPLICATES = "Semua issue di berkas ini sudah pernah diimpor. Tidak ada task baru.";

const DUPLICATES = "dilewati karena sudah pernah diimpor.";

/** The outcome in words (§5.10.4). Trello passes its own words: its file has cards. */
export function resultText(
  r: Pick<Result, "imported_items" | "imported_comments" | "skipped" | "duplicates">,
  skippedWhy = "dilewati karena diarsipkan di sumbernya.",
  allDuplicates = ALL_DUPLICATES,
): string {
  if (r.imported_items === 0 && r.duplicates > 0 && r.skipped === 0) return allDuplicates;
  const parts = [r.imported_items === 0 ? "Tidak ada task baru." : `${num(r.imported_items)} task diimpor, ${num(r.imported_comments)} komentar.`];
  if (r.duplicates > 0) parts.push(`${num(r.duplicates)} ${DUPLICATES}`);
  if (r.skipped > 0) parts.push(`${num(r.skipped)} ${skippedWhy}`);
  return parts.join(" ");
}

/** "1 di antaranya sudah dihapus …", or null: a deleted task is not brought back by importing again (G51). */
export const deletedText = (r: { duplicates_deleted: number }): string | null =>
  r.duplicates_deleted > 0 ? `${num(r.duplicates_deleted)} di antaranya sudah dihapus dari proyek ini dan tidak dibuat ulang.` : null;

// --- warnings ----------------------------------------------------------------------

const MORE = "more_warnings";
/** Issues, comments, labels or links that do not come along. */
const LEFT_OUT = new Set([
  "invalid_key", "duplicate_key", "archived_open_skipped", "too_many_comments", "too_many_labels", "too_many_modules", "too_many_links", "cell_truncated",
]);

export interface WarningGroup {
  code: string;
  message: string;
  /** Lines of the file, in order; empty for a warning about the whole file. */
  rows: number[];
}

/**
 * Equal warnings as one line with their rows, most important first: what is left out, then what concerns the
 * whole file or project, then fields that change; the api's "…dan n peringatan lain." last. Within a kind the
 * api's order stays (the import's own warnings come before the file's).
 */
export function warningGroups(ws: ImportWarning[]): WarningGroup[] {
  const groups = new Map<string, WarningGroup>();
  for (const w of ws) {
    const k = `${w.code}\n${w.message}`;
    const g = groups.get(k) ?? { code: w.code, message: w.message, rows: [] };
    if (w.row) g.rows.push(w.row);
    groups.set(k, g);
  }
  const rank = (g: WarningGroup) => (g.code === MORE ? 3 : LEFT_OUT.has(g.code) ? 0 : g.rows.length === 0 ? 1 : 2);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}

export const rowsText = (g: WarningGroup): string => (g.rows.length === 0 ? "" : `baris ${g.rows.join(", ")}`);

/** Every warning as plain text, one per line, for the clipboard. */
export const warningsText = (ws: ImportWarning[]): string =>
  warningGroups(ws)
    .map((g) => (g.rows.length === 0 ? g.message : `${g.message} (${rowsText(g)})`))
    .join("\n");

/** "3 peringatan"; the api lists at most 50 and sums up the rest, so then "Lebih dari 50 peringatan". */
export function warningsCount(ws: ImportWarning[]): string {
  const listed = ws.filter((w) => w.code !== MORE).length;
  return `${listed < ws.length ? "Lebih dari " : ""}${num(listed)} peringatan`;
}

// --- refusals ----------------------------------------------------------------------

/** The step (0 Berkas, 1 Status, 2 Orang, 3 Opsi) where a refused import can be fixed, or null: trying again is all there is. */
export function errorStep(err: unknown): number | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.code) {
    case "too_many_labels":
    case "too_many_modules":
      return 3;
    case "invalid_mapping":
      if (/status/i.test(err.message)) return 1;
      return /anggota/i.test(err.message) ? 2 : 3;
    case "invalid_csv":
    case "not_jira_csv":
    case "not_linear_csv":
    case "import_too_large":
    case "payload_too_large":
      return 0;
    default:
      return null;
  }
}
