// The toast text for someone else's change that is not on screen (the board
// page flashes the card instead when it is visible). Spec §5.0.5: no realtime
// toast for an archive (item.deleted reason "archived") nor for a system actor
// (auto-archive, unsnooze, roll-forward reconcile): the system is keyed on
// actor_user_id === null, never on a label. Pages (§5.0.3, P30, P31): a new page
// and a new title only; saving its content, moving, deleting and restoring it
// stay quiet.

import { deletedReason, REASON_ARCHIVED, type SyncEvent } from "@/lib/sync/ProjectSync";

/**
 * `who`: the actor's display name; `key`: the item key ("BIL-142") when known.
 * null: show no toast.
 */
export function remoteToastText(e: SyncEvent, who: string, key: string | undefined): string | null {
  if (e.actor_user_id === null) return null;
  const what = key ?? "sebuah task";
  switch (e.type) {
    case "item.created":
      return `${who} menambah ${what}`;
    case "item.updated":
      return `${who} mengubah ${what}`;
    case "item.deleted":
      return deletedReason(e.payload) === REASON_ARCHIVED ? null : `${who} menghapus sebuah task`;
    case "comment.created":
    case "comment.updated":
    case "comment.deleted":
      return `${who} berkomentar di ${what}`;
    case "page.created":
      return `${who} membuat halaman "${titleOf(e)}".`;
    case "page.updated":
      return (e.payload as { fields?: string[] }).fields?.includes("title") ? `${who} mengubah judul halaman menjadi "${titleOf(e)}".` : null;
    default:
      return null;
  }
}

/** The title in a page event's payload; a page without one reads "Tanpa judul". */
function titleOf(e: SyncEvent): string {
  return (e.payload as { title?: string }).title?.trim() || "Tanpa judul";
}
