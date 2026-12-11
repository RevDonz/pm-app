// Relations between tasks of one project (spec §5.2): blocks, duplicate_of and
// relates_to. "Diblokir oleh" is blocks seen from its target; relates_to is
// stored once (smaller id first) and shows on both sides. The other end of a
// row may be off the board (archived, or a declined intake request that was
// marked a duplicate): the caller resolves it through the lookup cache (F10)
// and passes it in `items` with the board items.

import { ApiError, apiFetch, newMutationId } from "./api";
import { compareInstant } from "./instant";
import type { Patch, ProjectSync } from "./sync/ProjectSync";
import type { Item, Relation, RelationKind } from "./types";

/** The panel's groups, in the spec's order. */
export const RELATION_GROUPS = ["blocks", "blockedBy", "duplicateOf", "hasDuplicates", "relatesTo"] as const;
export type RelationGroup = (typeof RELATION_GROUPS)[number];

export const GROUP_LABEL: Record<RelationGroup, string> = {
  blocks: "Memblokir",
  blockedBy: "Diblokir oleh",
  duplicateOf: "Duplikat dari",
  hasDuplicates: "Punya duplikat",
  relatesTo: "Terkait",
};

/** A kind as POST /api/items/{id}/relations takes it ("blocked_by" is stored as blocks reversed). */
export type RequestKind = RelationKind | "blocked_by";

/** What "+ Tambah relasi" offers, in this order ("Punya duplikat" is made from the duplicate's side). */
export const ADD_KINDS: { kind: RequestKind; label: string }[] = [
  { kind: "blocks", label: "Memblokir" },
  { kind: "blocked_by", label: "Diblokir oleh" },
  { kind: "duplicate_of", label: "Duplikat dari" },
  { kind: "relates_to", label: "Terkait" },
];

/** The group a new relation of `kind` lands in, seen from the item it was added on. */
export const GROUP_OF_KIND: Record<RequestKind, RelationGroup> = {
  blocks: "blocks",
  blocked_by: "blockedBy",
  duplicate_of: "duplicateOf",
  relates_to: "relatesTo",
};

export interface RelationEntry {
  relation: Relation;
  /** The id of the other end. */
  otherId: string;
  /** The other end, when it is on the board or resolved through the lookup cache. */
  other: Item | undefined;
  archived: boolean;
  /** The other end is an intake request that was declined (a duplicate marked from Intake). */
  declinedIntake: boolean;
}

export type RelationGroups = Partial<Record<RelationGroup, RelationEntry[]>>;

/** Where the other ends are looked up: a Map, or a getter over several (the board, then the lookup cache). */
export type ItemSource = Pick<ReadonlyMap<string, Item>, "get">;

function placeOf(itemId: string, r: Relation): { group: RelationGroup; otherId: string } | null {
  const from = r.from_item_id === itemId;
  const to = r.to_item_id === itemId;
  if (from === to) return null; // not this item's (a self relation never exists)
  switch (r.kind) {
    case "blocks":
      return from ? { group: "blocks", otherId: r.to_item_id } : { group: "blockedBy", otherId: r.from_item_id };
    case "duplicate_of":
      return from ? { group: "duplicateOf", otherId: r.to_item_id } : { group: "hasDuplicates", otherId: r.from_item_id };
    case "relates_to":
      return { group: "relatesTo", otherId: from ? r.to_item_id : r.from_item_id };
    default:
      return null; // a kind this client does not know
  }
}

/**
 * The item's relations by group, oldest first within a group. Only the
 * non-empty groups are present, in RELATION_GROUPS order.
 */
export function groupRelations(itemId: string, relations: Iterable<Relation>, items: ItemSource): RelationGroups {
  const by = new Map<RelationGroup, RelationEntry[]>();
  for (const r of relations) {
    const p = placeOf(itemId, r);
    if (!p) continue;
    const other = items.get(p.otherId);
    const entry: RelationEntry = {
      relation: r,
      otherId: p.otherId,
      other,
      archived: !!other?.archived_at,
      declinedIntake: other?.intake_state === "declined",
    };
    const list = by.get(p.group);
    if (list) list.push(entry);
    else by.set(p.group, [entry]);
  }
  const out: RelationGroups = {};
  for (const g of RELATION_GROUPS) {
    const list = by.get(g);
    if (!list) continue;
    list.sort((a, b) => compareInstant(a.relation.created_at, b.relation.created_at) || a.relation.id.localeCompare(b.relation.id));
    out[g] = list;
  }
  return out;
}

/** The ids of every other end of the item's relations. */
export function relatedIds(groups: RelationGroups): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(groups)) for (const e of list ?? []) out.add(e.otherId);
  return out;
}

/** "arsip" / "ditolak di Intake" (in brackets after the key in the row sentence), or null. */
export function entryNote(e: RelationEntry): string | null {
  if (e.declinedIntake) return "ditolak di Intake";
  if (e.archived) return "arsip";
  return null;
}

/** One row as a sentence: "Punya duplikat: T-9 (ditolak di Intake)" (the × button's description). */
export function relationRowText(group: RelationGroup, e: RelationEntry): string {
  const note = entryNote(e);
  return `${GROUP_LABEL[group]}: ${e.other ? e.other.key : "task lain"}${note ? ` (${note})` : ""}`;
}

/** Optimistic: the relation as the api will store it, under a temporary id until the echo. */
export function addRelationPatch(o: { tempId: string; projectId: string; itemId: string; otherId: string; kind: RequestKind; at: string }): Patch {
  let kind: RelationKind;
  let from = o.itemId;
  let to = o.otherId;
  if (o.kind === "blocked_by") {
    kind = "blocks";
    [from, to] = [to, from];
  } else kind = o.kind;
  if (kind === "relates_to" && from > to) [from, to] = [to, from];
  const r: Relation = { id: o.tempId, project_id: o.projectId, kind, from_item_id: from, to_item_id: to, created_at: o.at };
  return (st) => {
    const relations = new Map(st.relations);
    relations.set(r.id, r);
    return { ...st, relations };
  };
}

/** Optimistic: the relation is gone. */
export function removeRelationPatch(id: string): Patch {
  return (st) => {
    if (!st.relations.has(id)) return st;
    const relations = new Map(st.relations);
    relations.delete(id);
    return { ...st, relations };
  };
}

export const RELATION_TIMEOUT_MS = 15_000;
export const ADD_FAILED = "Gagal menambah relasi. Coba lagi.";
export const REMOVE_FAILED = "Gagal menghapus relasi.";
const RESYNC_MESSAGE = "Papan sedang disinkronkan, coba lagi";

export type RelationResult = { ok: true } | { ok: false; message: string };

function failure(err: unknown, fallback: string): RelationResult {
  // The api's own words (invalid_relation, relation_exists, relation_cycle, item_archived, …); never a raw status.
  return { ok: false, message: err instanceof ApiError && err.status !== 0 ? err.message : fallback };
}

/**
 * POST /api/items/{id}/relations, optimistic: the row shows at once and is
 * replaced by the relation.created echo (the response is not applied, web-notes
 * T24); a refusal rolls it back and returns the api's message.
 */
export async function addRelation(sync: ProjectSync, o: { projectId: string; itemId: string; otherId: string; kind: RequestKind }): Promise<RelationResult> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, addRelationPatch({ ...o, tempId: `tmp-${cmid}`, at: new Date().toISOString() }));
  try {
    await apiFetch(`/api/items/${encodeURIComponent(o.itemId)}/relations`, {
      method: "POST",
      json: { kind: o.kind, item_id: o.otherId },
      mutationId: cmid,
      timeoutMs: RELATION_TIMEOUT_MS,
    });
    sync.confirm(cmid);
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    return failure(err, ADD_FAILED);
  }
}

/** DELETE /api/relations/{id}, optimistic; a 404 means it is already gone (someone else removed it). */
export async function removeRelation(sync: ProjectSync, id: string): Promise<RelationResult> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, removeRelationPatch(id));
  try {
    await apiFetch<void>(`/api/relations/${encodeURIComponent(id)}`, { method: "DELETE", mutationId: cmid, timeoutMs: RELATION_TIMEOUT_MS });
    sync.confirm(cmid);
    return { ok: true };
  } catch (err) {
    if (err instanceof ApiError && err.code === "relation_not_found") {
      sync.confirm(cmid); // its relation.deleted echo is on the way (or already applied)
      return { ok: true };
    }
    sync.rollback(cmid);
    return failure(err, REMOVE_FAILED);
  }
}
