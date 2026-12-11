// The toast text for someone else's change that is not on screen (the board
// page flashes the card instead when it is visible). Spec §5.0.5: no realtime
// toast for an archive (item.deleted reason "archived") nor for a system actor
// (auto-archive, unsnooze, roll-forward reconcile): the system is keyed on
// actor_user_id === null, never on a label.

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
    default:
      return null;
  }
}
