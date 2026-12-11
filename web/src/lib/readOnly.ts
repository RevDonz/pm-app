// The one read-only rule for a task (spec §5.4, §5.3): an archived task, or any
// task of an archived project, takes no writes from members (the api answers
// 409 item_archived / project_archived). The palette's commands and the item
// panel both ask this, so they never disagree.

import type { Item } from "./types";

export function itemReadOnly(item: Pick<Item, "archived_at">, projectArchived: boolean): boolean {
  return projectArchived || !!item.archived_at;
}

/** An intake request (pending, snoozed or declined): not on the board, takes no relations (spec §5.5). */
export function inIntake(item: Pick<Item, "intake_state">): boolean {
  const s = item.intake_state ?? null;
  return s !== null && s !== "accepted";
}

/** New relations, and removing them, are offered only on a writable task that is not an intake request. */
export function relationsWritable(item: Pick<Item, "archived_at" | "intake_state">, projectArchived: boolean): boolean {
  return !itemReadOnly(item, projectArchived) && !inIntake(item);
}
