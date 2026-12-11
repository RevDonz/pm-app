// Project statuses as user data (spec §5.1): category copy, the delete rules
// (ruling F7) and the REST calls of Pengaturan proyek › Status. The list itself
// lives in the realtime store (status.updated carries the full ordered list).

import { apiFetch } from "./api";
import { sortedStatuses } from "./board";
import type { Status, StatusCategory } from "./types";

/** Board order of the categories (statuses.categoryOrder in the api). */
export const CATEGORY_ORDER: readonly StatusCategory[] = ["backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"];

/** statuses.CategoryLabel in the api (its status_required message uses these). */
export const CATEGORY_LABEL: Record<StatusCategory, string> = {
  backlog: "Backlog",
  unstarted: "Belum mulai",
  started: "Sedang dikerjakan",
  review: "Review",
  awaiting_confirmation: "Menunggu Konfirmasi",
  done: "Selesai",
  cancelled: "Dibatalkan",
};

/** One line of help per category. */
export const CATEGORY_HELP: Record<StatusCategory, string> = {
  backlog: "Ide dan permintaan yang belum dijadwalkan.",
  unstarted: "Siap dikerjakan, belum dimulai.",
  started: "Sedang dikerjakan tim.",
  review: "Menunggu dicek sebelum selesai.",
  awaiting_confirmation: "Task di sini mengirim email konfirmasi ke pemohon.",
  done: "Pekerjaan selesai.",
  cancelled: "Tidak dikerjakan.",
};

/** A new status starts in "Sedang dikerjakan". */
export const DEFAULT_NEW_CATEGORY: StatusCategory = "started";

/** statuses.MaxStatuses in the api. */
export const MAX_STATUSES = 20;
export const MAX_STATUS_NAME = 40;

/** projects.IsOpenCategory. awaiting_confirmation is "not closed" but not open (ruling F7). */
export function isOpenCategory(c: StatusCategory): boolean {
  return c === "backlog" || c === "unstarted" || c === "started" || c === "review";
}

/** Categories a project must keep one status of (statuses.Required). */
const REQUIRED: ReadonlySet<StatusCategory> = new Set(["unstarted", "started", "awaiting_confirmation", "done", "cancelled"]);

/**
 * Where the tasks of `from` may go when it is deleted (workflow.ValidReassignTarget):
 * a status of the same category, or any open status when `from` is open. Never
 * `from` itself. In board order.
 */
export function validMoveTargets(statuses: Status[], from: Status): Status[] {
  return sortedStatuses(statuses).filter(
    (s) => s.id !== from.id && (s.category === from.category || (isOpenCategory(s.category) && isOpenCategory(from.category))),
  );
}

/** The api's status_required message when deleting `st` would leave its required category empty, else null. */
export function requiredBlock(statuses: Status[], st: Status): string | null {
  if (!REQUIRED.has(st.category)) return null;
  if (statuses.some((s) => s.id !== st.id && s.category === st.category)) return null;
  return `Proyek harus punya minimal satu status ${CATEGORY_LABEL[st.category]}.`;
}

/** The delete dialog's sentence over the target select. */
export function deleteMoveText(items: number, archived: number): string {
  return archived > 0 ? `${items} task (termasuk ${archived} di arsip) akan dipindah ke:` : `${items} task akan dipindah ke:`;
}

/** `ids` with `id` moved to index `to` (arrayMove). Unchanged when `id` is absent or `to` is out of range. */
export function moveIds(ids: string[], id: string, to: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0 || to < 0 || to >= ids.length || from === to) return ids;
  const out = ids.filter((x) => x !== id);
  out.splice(to, 0, id);
  return out;
}

/** The statuses in the order of `ids` (any not named keep their order, last), positions rewritten 0..n-1. */
export function withOrder(statuses: Status[], ids: string[]): Status[] {
  const rank = new Map(ids.map((id, i) => [id, i]));
  const sorted = sortedStatuses(statuses);
  const named = ids.map((id) => sorted.find((s) => s.id === id)).filter((s): s is Status => !!s);
  const rest = sorted.filter((s) => !rank.has(s.id));
  return [...named, ...rest].map((s, i) => (s.position === i ? s : { ...s, position: i }));
}

/** `created` (a POST response) at its api position; the same list when it is already there. */
export function insertStatus(statuses: Status[], created: Status): Status[] {
  if (statuses.some((s) => s.id === created.id)) return statuses;
  const ids = sortedStatuses(statuses).map((s) => s.id);
  ids.splice(Math.min(Math.max(created.position, 0), ids.length), 0, created.id);
  return withOrder([...statuses, created], ids);
}

// --- REST (admin only; every call carries the X-Client-Mutation-Id the status.updated echo returns) ---

export interface StatusUsage {
  status_id: string;
  /** Tasks on the board, in the archive and in intake (not deleted). */
  items: number;
  archived: number;
}

export const statusUsageKey = (projectId: string) => ["status-usage", projectId] as const;

export async function fetchStatusUsage(projectId: string): Promise<Map<string, StatusUsage>> {
  const out = await apiFetch<{ usage: StatusUsage[] }>(`/api/projects/${projectId}/statuses/usage`);
  return new Map(out.usage.map((u) => [u.status_id, u]));
}

export interface NewStatus {
  name: string;
  category: StatusCategory;
  color: string;
}

export async function createStatus(projectId: string, s: NewStatus, mutationId: string): Promise<Status> {
  const out = await apiFetch<{ status: Status }>(`/api/projects/${projectId}/statuses`, { method: "POST", json: s, mutationId });
  return out.status;
}

export async function patchStatus(statusId: string, patch: Partial<NewStatus>, mutationId: string): Promise<Status> {
  const out = await apiFetch<{ status: Status }>(`/api/statuses/${statusId}`, { method: "PATCH", json: patch, mutationId });
  return out.status;
}

export async function reorderStatuses(projectId: string, ids: string[], mutationId: string): Promise<Status[]> {
  const out = await apiFetch<{ statuses: Status[] }>(`/api/projects/${projectId}/statuses/order`, {
    method: "PUT",
    json: { status_ids: ids },
    mutationId,
  });
  return out.statuses;
}

/** DELETE /api/statuses/{id}?move_to= (204). `moveTo` null sends none (an empty status). */
export async function deleteStatus(statusId: string, moveTo: string | null, mutationId: string): Promise<void> {
  const q = moveTo ? `?move_to=${encodeURIComponent(moveTo)}` : "";
  await apiFetch<void>(`/api/statuses/${statusId}${q}`, { method: "DELETE", mutationId });
}
