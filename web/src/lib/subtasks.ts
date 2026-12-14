// Sub-tasks, "Diblokir" and the per-card meta of the board and the List
// (spec §5.2). Pure: the caller passes the store's maps and a category lookup.

import { useState } from "react";
import type { Item, Relation, Status, StatusCategory } from "./types";

export type CategoryOf = (statusId: string) => StatusCategory | undefined;

export interface SubtaskProgress {
  done: number;
  /** Children minus the cancelled ones (archived ones never count). */
  total: number;
  /** "2/5 selesai", "Semua dibatalkan", or "" without children. */
  label: string;
}

export const ALL_CANCELLED = "Semua dibatalkan";

/**
 * done / (children − cancelled), counted over the children on the board
 * (spec §5.2 "Ruling (progres sub-task)"): an archived child counts neither
 * above nor below the line. A child in a status the client does not know yet
 * counts as not done.
 */
export function subtaskProgress(children: Item[], categoryOf: CategoryOf): SubtaskProgress {
  let done = 0;
  let total = 0;
  let cancelled = 0;
  for (const c of children) {
    if (c.archived_at) continue;
    const cat = categoryOf(c.status_id);
    if (cat === "cancelled") {
      cancelled++;
      continue;
    }
    total++;
    if (cat === "done") done++;
  }
  if (total === 0) return { done: 0, total: 0, label: cancelled > 0 ? ALL_CANCELLED : "" };
  return { done, total, label: `${done}/${total} selesai` };
}

/** The short form on a card or a section header: "2/5", or "Dibatalkan" when every child is cancelled. */
export function subtaskChipText(p: SubtaskProgress): string {
  return p.total === 0 ? "Dibatalkan" : `${p.done}/${p.total}`;
}

/** The children of `parentId` on the board, oldest first (by number). */
export function childrenOf(items: Map<string, Item>, parentId: string): Item[] {
  const out: Item[] = [];
  for (const it of items.values()) if (it.parent_id === parentId) out.push(it);
  return out.sort((a, b) => a.number - b.number);
}

/**
 * A blocker still in the way: a board task (not archived, not an intake request
 * short of accepted) that is not in Done/Dibatalkan. An archived one never counts (ruling F10).
 */
export function blocking(fromId: string, items: Map<string, Item>, categoryOf: CategoryOf): boolean {
  const from = items.get(fromId);
  if (!from || from.archived_at) return false;
  if (from.intake_state && from.intake_state !== "accepted") return false;
  const cat = categoryOf(from.status_id);
  return cat !== "done" && cat !== "cancelled";
}

/** "Diblokir": some `blocks` relation points at this item from a task that is not finished yet. */
export function isBlocked(itemId: string, relations: Map<string, Relation>, items: Map<string, Item>, categoryOf: CategoryOf): boolean {
  for (const r of relations.values()) if (r.kind === "blocks" && r.to_item_id === itemId && blocking(r.from_item_id, items, categoryOf)) return true;
  return false;
}

/** What a card or a List row shows beyond the item itself. */
export interface CardMeta {
  blocked: boolean;
  /** Set on a task with sub-tasks on the board. */
  progress: SubtaskProgress | null;
  /** Set on a sub-task whose parent is on the board ("↳ BIL-140"). */
  parentKey: string | null;
}

function sameMeta(a: CardMeta, b: CardMeta): boolean {
  return (
    a.blocked === b.blocked &&
    a.parentKey === b.parentKey &&
    (a.progress === b.progress ||
      (!!a.progress && !!b.progress && a.progress.done === b.progress.done && a.progress.total === b.progress.total && a.progress.label === b.progress.label))
  );
}

/**
 * The meta of every item that has any, in one pass over the items and the
 * relations (items without meta have no entry). An entry equal to the one in
 * `prev` is reused, so memoised cards whose meta did not change keep their props;
 * when every entry is reused and none is gone, `prev` itself is returned, so the
 * memoised columns that take the map keep theirs too.
 */
export function cardMeta(
  items: Map<string, Item>,
  relations: Map<string, Relation>,
  categoryOf: CategoryOf,
  prev?: ReadonlyMap<string, CardMeta>,
): ReadonlyMap<string, CardMeta> {
  const blocked = new Set<string>();
  for (const r of relations.values()) {
    if (r.kind === "blocks" && !blocked.has(r.to_item_id) && blocking(r.from_item_id, items, categoryOf)) blocked.add(r.to_item_id);
  }
  const kids = new Map<string, Item[]>();
  for (const it of items.values()) {
    if (!it.parent_id) continue;
    const list = kids.get(it.parent_id);
    if (list) list.push(it);
    else kids.set(it.parent_id, [it]);
  }
  const out = new Map<string, CardMeta>();
  let changed = false;
  for (const it of items.values()) {
    const children = kids.get(it.id);
    const parentKey = it.parent_id ? (items.get(it.parent_id)?.key ?? null) : null;
    const isBlockedNow = blocked.has(it.id);
    if (!children && !parentKey && !isBlockedNow) continue;
    const next: CardMeta = { blocked: isBlockedNow, progress: children ? subtaskProgress(children, categoryOf) : null, parentKey };
    const old = prev?.get(it.id);
    if (old && sameMeta(old, next)) out.set(it.id, old);
    else {
      out.set(it.id, next);
      changed = true;
    }
  }
  // Same size and every entry reused: nothing was added, changed or removed.
  return prev && !changed && out.size === prev.size ? prev : out;
}

/** cardMeta over the whole store (not the filtered view); equal entries keep their identity across renders. */
export function useCardMeta(items: Map<string, Item>, relations: Map<string, Relation>, statuses: Status[]): ReadonlyMap<string, CardMeta> {
  const compute = (prev?: ReadonlyMap<string, CardMeta>) => {
    const cats = new Map(statuses.map((s) => [s.id, s.category]));
    return cardMeta(items, relations, (id) => cats.get(id), prev);
  };
  const [memo, setMemo] = useState(() => ({ items, relations, statuses, meta: compute() as ReadonlyMap<string, CardMeta> }));
  if (memo.items !== items || memo.relations !== relations || memo.statuses !== statuses) {
    // Derived state (adjusted during render): the previous meta seeds the identity reuse.
    const next = { items, relations, statuses, meta: compute(memo.meta) };
    setMemo(next);
    return next.meta;
  }
  return memo.meta;
}

/** "BIL-140", "bil-140", "140" or "#140" → "BIL-140" (this project's key); anything else → null. */
export function parseParentKey(raw: string, projectKey: string): string | null {
  const s = raw.trim().toUpperCase();
  const num = /^#?(\d+)$/.exec(s);
  if (num) return `${projectKey}-${Number(num[1])}`;
  const full = /^([A-Z][A-Z0-9]{1,9})-(\d+)$/.exec(s);
  return full ? `${full[1]}-${Number(full[2])}` : null;
}
