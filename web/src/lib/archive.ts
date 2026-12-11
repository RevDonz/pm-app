// Archiving tasks (spec §5.3): who may be archived, the actions, and the
// archive page's data. One source of truth for the task menu, the palette and
// the column action. Archive and restore answer {id, version}, never a DTO: the
// card leaves the board optimistically and comes back with the item.created
// echo; archive-page DTOs live in TanStack (["archived", projectId, q]), never
// in ProjectSync.

import { ApiError, apiFetch, newMutationId } from "./api";
import { showSnackbar } from "./snackbar";
import { removeItem, type ProjectSync } from "./sync/ProjectSync";
import type { Item, StatusCategory } from "./types";
import { todayWIB } from "./wib";

export const ARCHIVE_NOT_CLOSED = "Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan.";
export const ARCHIVE_OPEN_SUBTASKS = "Sub-task belum selesai.";
/** item_in_intake (spec §5.5); the task menu shows no Arsipkan for an intake request at all. */
export const ARCHIVE_IN_INTAKE = "Terima task ini dulu dari Intake.";

export const ARCHIVE_TIMEOUT_MS = 15_000;
const RESYNC_MESSAGE = "Papan sedang disinkronkan, coba lagi";
export const ARCHIVE_FAILED = "Gagal mengarsipkan task";
export const UNARCHIVE_FAILED = "Gagal memulihkan task";

/** Done and cancelled: the only categories the archive holds. */
export const isClosedCategory = (c: StatusCategory | undefined): boolean => c === "done" || c === "cancelled";

/**
 * Why `item` cannot be archived, as the text the task menu shows under the
 * disabled Arsipkan, or null when it can (spec §5.3): its status (`category`)
 * must be Selesai or Dibatalkan, it must not be an intake request (B1), and no
 * sub-task among `children` may be unfinished; awaiting confirmation counts as
 * unfinished (F23). `children` may hold any items: only those whose parent is
 * `item` count, and `categoryOf` gives their status category.
 */
export function archiveBlockReason(
  item: Item,
  category: StatusCategory | undefined,
  children: Iterable<Item>,
  categoryOf: (statusId: string) => StatusCategory | undefined,
): string | null {
  const state = item.intake_state ?? null;
  if (state !== null && state !== "accepted") return ARCHIVE_IN_INTAKE;
  if (!isClosedCategory(category)) return ARCHIVE_NOT_CLOSED;
  for (const c of children) {
    if (c.parent_id !== item.id || c.id === item.id) continue;
    if (!isClosedCategory(categoryOf(c.status_id))) return ARCHIVE_OPEN_SUBTASKS;
  }
  return null;
}

export type ActionResult = { ok: true } | { ok: false; message: string };

const failure = (err: unknown, fallback: string): string => (err instanceof ApiError && err.status !== 0 ? err.message : fallback);

/**
 * POST /api/items/{id}/archive: the card leaves the board at once; the answer
 * {id, version} confirms it (ConfirmedDTO `removed`), a failure puts it back.
 */
export async function archiveItem(sync: ProjectSync, itemId: string): Promise<ActionResult> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, removeItem(itemId));
  try {
    const removed = await apiFetch<{ id: string; version: number }>(`/api/items/${encodeURIComponent(itemId)}/archive`, {
      method: "POST",
      mutationId: cmid,
      timeoutMs: ARCHIVE_TIMEOUT_MS,
    });
    sync.confirm(cmid, { removed });
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    return { ok: false, message: failure(err, ARCHIVE_FAILED) };
  }
}

/** POST /api/items/{id}/unarchive (Pulihkan, Urungkan): the item.created echo puts the card back. */
export async function unarchiveItem(itemId: string): Promise<ActionResult> {
  try {
    await apiFetch<{ id: string; version: number }>(`/api/items/${encodeURIComponent(itemId)}/unarchive`, {
      method: "POST",
      mutationId: newMutationId(),
      timeoutMs: ARCHIVE_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, message: failure(err, UNARCHIVE_FAILED) };
  }
}

/** The answer of "Arsipkan semua di kolom ini". */
export interface ColumnArchiveResult {
  archived: number;
  skipped: number;
}

/** POST /api/projects/{id}/archive-closed {status_id}: the item.deleted echoes (or one project.resync) clear the column. */
export function archiveColumn(projectId: string, statusId: string): Promise<ColumnArchiveResult> {
  return apiFetch<ColumnArchiveResult>(`/api/projects/${encodeURIComponent(projectId)}/archive-closed`, {
    method: "POST",
    json: { status_id: statusId },
    mutationId: newMutationId(),
    timeoutMs: 30_000,
  });
}

/** "45 diarsipkan. 3 dilewati karena sub-task belum selesai." (the second sentence only when some were skipped). */
export function archiveColumnResultText(r: ColumnArchiveResult): string {
  const head = `${r.archived} diarsipkan.`;
  return r.skipped > 0 ? `${head} ${r.skipped} dilewati karena sub-task belum selesai.` : head;
}

/** The WIB day ("YYYY-MM-DD") an archive instant falls on, for formatDayMonth / formatDayMonthYear. */
export function archivedOn(archivedAt: string | null | undefined): string | null {
  if (!archivedAt) return null;
  const ms = Date.parse(archivedAt);
  return Number.isNaN(ms) ? null : todayWIB(ms);
}

// --- the archive page -------------------------------------------------------

/** One page of GET /api/projects/{id}/archived (50 a page, newest archive first). */
export interface ArchivedPage {
  items: Item[];
  next_cursor: string | null;
}

/** TanStack key of the archive list; ["archived", projectId] covers every q. */
export const archivedQueryKey = (projectId: string, q: string) => ["archived", projectId, q.trim()] as const;

export function fetchArchivedPage(projectId: string, q: string, cursor: string | null, signal?: AbortSignal): Promise<ArchivedPage> {
  const params = new URLSearchParams();
  const t = q.trim();
  if (t) params.set("q", t);
  if (cursor) params.set("cursor", cursor);
  const qs = params.toString();
  return apiFetch<ArchivedPage>(`/api/projects/${encodeURIComponent(projectId)}/archived${qs ? `?${qs}` : ""}`, { signal, timeoutMs: 15_000 });
}

/** The archive page's message for an empty result, or null when there are rows. */
export function archivePageMessage(q: string, count: number): string | null {
  if (count > 0) return null;
  const t = q.trim();
  return t ? `Tidak ada task arsip yang cocok dengan "${t}".` : "Belum ada task yang diarsipkan.";
}

/**
 * After archiving one task yourself: "{KEY} diarsipkan." with Urungkan
 * (unarchive; the card comes back with the echo). When it closes, focus goes
 * to the heading of the task's column.
 */
export function announceArchived(item: Pick<Item, "id" | "key" | "status_id">): void {
  showSnackbar({
    text: `${item.key} diarsipkan.`,
    statusId: item.status_id,
    action: {
      label: "Urungkan",
      run: () =>
        void unarchiveItem(item.id).then((r) => {
          if (!r.ok) showSnackbar({ text: r.message, statusId: item.status_id });
        }),
    },
  });
}
