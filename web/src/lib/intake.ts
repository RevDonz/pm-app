// The Intake page (spec §5.5): requests waiting to be screened, their chip,
// the snooze dates and the actions. Pending and snoozed requests live in the
// project store (state.intake); declined ones only in TanStack
// (["intake-declined", projectId]), never in ProjectSync. Every action answers
// {id, version}, never a DTO: the request leaves the list optimistically and
// the echo does the rest (accept → item.created on the board; decline,
// duplicate → ConfirmedDTO `removed`; snooze, reopen → intake.updated).

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, newMutationId } from "./api";
import type { ActionResult } from "./archive";
import { sortedStatuses } from "./board";
import { compareInstant } from "./instant";
import { lookupQueryKey, type LookupResult } from "./search";
import { patchItem, removeItem, type ProjectSync, type SyncEvent } from "./sync/ProjectSync";
import type { Activity, Cycle, Item, Status, StatusCategory } from "./types";
import { addDays, formatWeekdayDayMonth, todayWIB } from "./wib";

export type IntakeTab = "pending" | "snoozed" | "declined";
export const INTAKE_TABS: readonly IntakeTab[] = ["pending", "snoozed", "declined"];

/** The `tab` search param (pending when absent or unknown). */
export function intakeTabFrom(param: string | null): IntakeTab {
  return param === "snoozed" || param === "declined" ? param : "pending";
}

export const INTAKE_TITLE = "Intake";
export const INTAKE_SUBTITLE = "Permintaan yang belum disaring. Terima untuk memasukkannya ke papan.";
export const INTAKE_PLACEHOLDER = "Catat permintaan… (Enter)";
export const INTAKE_LOAD_FAILED = "Intake tidak bisa dimuat.";
export const INTAKE_NO_MATCH = "Tidak ada permintaan yang cocok dengan filter.";
export const INTAKE_EMPTY: Record<IntakeTab, string> = {
  pending: "Semua permintaan sudah disaring.",
  snoozed: "Tidak ada yang ditunda.",
  declined: "Belum ada yang ditolak.",
};

// --- dates ------------------------------------------------------------------

export type SnoozeLabel = "Besok" | "Senin depan" | "1 bulan lagi";

/** The api refuses a snooze further than this many days from today (WIB). */
export const MAX_SNOOZE_DAYS = 365;

/** `date` plus `n` calendar months, kept to the last day of a shorter month (31 Jan + 1 → 28 Feb). */
function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/**
 * The "Tunda sampai…" presets on today's WIB date (never the browser's zone):
 * tomorrow, the next Monday after today, and the same day next month.
 */
export function snoozePresets(now: number = Date.now()): { label: SnoozeLabel; until: string }[] {
  const today = todayWIB(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const toMonday = (8 - weekday) % 7 || 7;
  return [
    { label: "Besok", until: addDays(today, 1) },
    { label: "Senin depan", until: addDays(today, toMonday) },
    { label: "1 bulan lagi", until: addMonths(today, 1) },
  ];
}

/** "Pilih tanggal…": after today and at most a year ahead (the api's rule, 422 invalid_snooze otherwise). */
export function snoozeBounds(now: number = Date.now()): { min: string; max: string } {
  const today = todayWIB(now);
  return { min: addDays(today, 1), max: addDays(today, MAX_SNOOZE_DAYS) };
}

/** The panel's chip in place of the status (spec §5.5). */
export function intakeChip(item: Pick<Item, "intake_state" | "intake_snoozed_until">): string {
  switch (item.intake_state) {
    case "pending":
      return "Menunggu disaring";
    case "snoozed":
      return item.intake_snoozed_until ? `Ditunda sampai ${formatWeekdayDayMonth(item.intake_snoozed_until)}` : "Ditunda";
    case "declined":
      return "Ditolak";
    default:
      return "";
  }
}

/**
 * The request was declined before (and reopened since): declining it again
 * emails the requester a second time (web-notes "Intake (T31)").
 */
export function declinedBefore(activity: readonly Activity[] | undefined): boolean {
  return !!activity?.some((a) => a.kind === "intake_declined");
}

// --- lists ------------------------------------------------------------------

/**
 * The store's requests in one state: Menunggu newest first (by instant, never
 * by string), Ditunda by the date they come back.
 */
export function intakeRows(intake: Map<string, Item>, state: "pending" | "snoozed"): Item[] {
  const rows = [...intake.values()].filter((it) => it.intake_state === state);
  if (state === "snoozed") {
    return rows.sort((a, b) => (a.intake_snoozed_until ?? "").localeCompare(b.intake_snoozed_until ?? "") || b.number - a.number);
  }
  return rows.sort((a, b) => compareInstant(b.created_at, a.created_at) || b.number - a.number);
}

const OPEN: readonly StatusCategory[] = ["backlog", "unstarted", "started", "review"];

/** Where "Terima" may put a request: the open statuses (422 invalid_status otherwise), in board order. */
export function acceptStatuses(statuses: Status[]): Status[] {
  return sortedStatuses(statuses).filter((s) => OPEN.includes(s.category));
}

/** The dialog's default: the first unstarted status, else the first open one. */
export function defaultAcceptStatus(statuses: Status[]): string | null {
  const open = acceptStatuses(statuses);
  return (open.find((s) => s.category === "unstarted") ?? open[0])?.id ?? null;
}

/** Cycles a request may join on accept: not ended on `today` (WIB, ruling F31), by start date. */
export function acceptCycles(cycles: Iterable<Cycle>, today: string): Cycle[] {
  return [...cycles].filter((c) => c.end_date >= today).sort((a, b) => a.start_date.localeCompare(b.start_date) || a.name.localeCompare(b.name));
}

// --- actions ----------------------------------------------------------------

export const INTAKE_TIMEOUT_MS = 15_000;
const RESYNC_MESSAGE = "Papan sedang disinkronkan, coba lagi";
export const ACCEPT_FAILED = "Gagal menerima permintaan";
export const DECLINE_FAILED = "Gagal menolak permintaan";
export const DUPLICATE_FAILED = "Gagal menandai duplikat";
export const SNOOZE_FAILED = "Gagal menunda permintaan";
export const REOPEN_FAILED = "Gagal membuka lagi permintaan";

const failure = (err: unknown, fallback: string): string => (err instanceof ApiError && err.status !== 0 ? err.message : fallback);

type Version = { id: string; version: number };

const post = (itemId: string, action: string, cmid: string, json?: Record<string, unknown>) =>
  apiFetch<Version>(`/api/items/${encodeURIComponent(itemId)}/intake/${action}`, { method: "POST", mutationId: cmid, timeoutMs: INTAKE_TIMEOUT_MS, json });

/**
 * One optimistic action on a request held by the store: `patch` at once, then
 * POST; `removed` confirms with {removed} (the request left for good: decline,
 * duplicate), otherwise the patch waits for the echo (accept's item.created
 * carries the very version answered, which a {removed} tombstone would block).
 */
async function act(
  sync: ProjectSync,
  itemId: string,
  action: string,
  json: Record<string, unknown> | undefined,
  patch: ReturnType<typeof removeItem>,
  removed: boolean,
  fallback: string,
): Promise<ActionResult> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, patch);
  try {
    const res = await post(itemId, action, cmid, json);
    sync.confirm(cmid, removed ? { removed: res } : undefined);
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    return { ok: false, message: failure(err, fallback) };
  }
}

export interface AcceptInput {
  status_id: string;
  assign_to_me: boolean;
  /** null: no cycle (the field is left out). */
  cycle_id: string | null;
}

/** POST …/intake/accept: off the list at once; the item.created echo puts the task on the board. */
export function acceptIntake(sync: ProjectSync, itemId: string, input: AcceptInput): Promise<ActionResult> {
  const json: Record<string, unknown> = { status_id: input.status_id, assign_to_me: input.assign_to_me };
  if (input.cycle_id) json.cycle_id = input.cycle_id;
  return act(sync, itemId, "accept", json, removeItem(itemId), false, ACCEPT_FAILED);
}

/** POST …/intake/decline {reason?, notify_requester?}: the reason (trimmed) becomes an internal comment. */
export function declineIntake(sync: ProjectSync, itemId: string, input: { reason?: string; notify_requester?: boolean }): Promise<ActionResult> {
  const json: Record<string, unknown> = {};
  const reason = input.reason?.trim();
  if (reason) json.reason = reason;
  if (input.notify_requester !== undefined) json.notify_requester = input.notify_requester;
  return act(sync, itemId, "decline", json, removeItem(itemId), true, DECLINE_FAILED);
}

/** POST …/intake/duplicate {item_id, notify_requester?}: declined, with a duplicate_of relation to item_id. */
export function duplicateIntake(sync: ProjectSync, itemId: string, input: { item_id: string; notify_requester?: boolean }): Promise<ActionResult> {
  const json: Record<string, unknown> = { item_id: input.item_id };
  if (input.notify_requester !== undefined) json.notify_requester = input.notify_requester;
  return act(sync, itemId, "duplicate", json, removeItem(itemId), true, DUPLICATE_FAILED);
}

/** POST …/intake/snooze {until}: the row moves to Ditunda at once. */
export function snoozeIntake(sync: ProjectSync, itemId: string, until: string): Promise<ActionResult> {
  return act(sync, itemId, "snooze", { until }, patchItem(itemId, { intake_state: "snoozed", intake_snoozed_until: until }), false, SNOOZE_FAILED);
}

/** POST …/intake/reopen (a declined request, not in the store): the intake.updated echo brings it back to Menunggu. */
export async function reopenIntake(sync: ProjectSync, itemId: string): Promise<ActionResult> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  try {
    await post(itemId, "reopen", newMutationId());
    return { ok: true };
  } catch (err) {
    return { ok: false, message: failure(err, REOPEN_FAILED) };
  }
}

// --- the Ditolak list ---------------------------------------------------------

/** One page of GET /api/projects/{id}/intake?state=declined (50 a page, newest change first). */
export interface DeclinedPage {
  items: Item[];
  next_cursor: string | null;
}

/** TanStack key of the Ditolak list (ruling F14: refreshed when a request is declined or reopened). */
export const declinedQueryKey = (projectId: string) => ["intake-declined", projectId] as const;

export function fetchDeclinedPage(projectId: string, cursor: string | null, signal?: AbortSignal): Promise<DeclinedPage> {
  const params = new URLSearchParams({ state: "declined" });
  if (cursor) params.set("cursor", cursor);
  return apiFetch<DeclinedPage>(`/api/projects/${encodeURIComponent(projectId)}/intake?${params.toString()}`, { signal, timeoutMs: INTAKE_TIMEOUT_MS });
}

// --- page logic (the Intake page; unit-tested here) ---------------------------

/** After a request left the list: the row after it, else the one before, else none. */
export function nextKeyAfter(rows: readonly Pick<Item, "id" | "key">[], id: string): string | null {
  const i = rows.findIndex((x) => x.id === id);
  return i < 0 ? null : ((rows[i + 1] ?? rows[i - 1])?.key ?? null);
}

/**
 * Ruling F14: the Ditolak list is out of date after a snapshot or a resync, a
 * request declined by anyone (intake.updated declined), or any intake event on
 * a row it holds (`held`: reopened or deleted elsewhere).
 */
export function declinedRefreshNeeded(e: SyncEvent | null, held: (id: string) => boolean): boolean {
  if (e === null || e.type === "project.resync") return true;
  if (e.type !== "intake.updated" && e.type !== "intake.deleted") return false;
  const p = (e.payload ?? {}) as { id?: string; intake_state?: string };
  const id = p.id ?? e.entity_id;
  return p.intake_state === "declined" || (!!id && held(id));
}

/**
 * A reopen succeeded: the row leaves every Ditolak page at once, and the
 * panel's lookup copy reads pending, so it never offers Buka lagi again while
 * the intake.updated echo is on its way (the server is pending already).
 */
export function afterReopen(qc: QueryClient, projectId: string, item: Pick<Item, "id" | "key">): void {
  qc.setQueryData<InfiniteData<DeclinedPage>>(declinedQueryKey(projectId), (d) =>
    d && { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((x) => x.id !== item.id) })) },
  );
  qc.setQueryData<LookupResult>(lookupQueryKey(item.key), (d) =>
    d && d.item.id === item.id ? { ...d, item: { ...d.item, intake_state: "pending", intake_snoozed_until: null } } : d,
  );
  void qc.invalidateQueries({ queryKey: declinedQueryKey(projectId) });
}
