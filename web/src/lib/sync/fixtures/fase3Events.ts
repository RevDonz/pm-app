// A protocol-4 snapshot and an in-order event stream that uses every page.*
// event type (spec §5.0.3, §5.6.2), shaped exactly like the api's payloads
// (pages.Meta, pages.UpdatedPayload, pages.Delete/Restore), with item events in
// between. Fed to both the current ProjectSync and the frozen protocol-3 copy
// (legacy/ProjectSyncV3.ts): an old tab must ignore pages and keep its board
// and its seq right.

import type { SyncEvent } from "../ProjectSync";
import { FX_ACTOR, FX_PROJECT, fase2Snapshot, fxItem } from "./fase2Events";
import type { Item, PageMeta, Snapshot } from "@/lib/types";

const T = "2026-12-12T03:00:00Z";

export function fxPage(id: string, over: Partial<PageMeta> = {}): PageMeta {
  return {
    id,
    project_id: FX_PROJECT,
    parent_id: null,
    title: `Halaman ${id}`,
    sort_key: "a0",
    version: 1,
    content_rev: 0,
    has_content: false,
    created_by: FX_ACTOR,
    created_at: T,
    updated_by: FX_ACTOR,
    updated_at: T,
    content_updated_by: null,
    content_updated_at: null,
    ...over,
  };
}

/** Board items a and b; pages pg1 (with sub-page pg2) and pg3. */
export const fase3Snapshot: Snapshot = {
  ...fase2Snapshot,
  items: [fxItem("a", 1), fxItem("b", 2)],
  intake: [],
  relations: [],
  cycles: [],
  modules: [],
  views: [],
  pages: [fxPage("pg1"), fxPage("pg3", { sort_key: "a1" }), fxPage("pg2", { parent_id: "pg1" })],
  seq: 20,
  protocol: 4,
};

let seq = fase3Snapshot.seq;
function e(type: string, payload: unknown, entity: string, version: number, actor: string | null = FX_ACTOR): SyncEvent {
  seq++;
  return { seq, type, entity_id: entity, version, client_mutation_id: null, actor_user_id: actor, payload };
}
const itemE = (type: string, it: Item) => e(type, it, it.id, it.version);
const pageE = (type: string, p: PageMeta, fields?: string[], actor: string | null = FX_ACTOR) =>
  e(type, fields ? { ...p, fields } : p, p.id, p.version, actor);

/** In seq order, starting right after fase3Snapshot.seq. */
export const fase3Events: SyncEvent[] = [
  pageE("page.created", fxPage("pg4", { title: "", sort_key: "a2" })),
  itemE("item.updated", fxItem("a", 1, { version: 2, title: "Task 1 baru" })),
  pageE("page.updated", fxPage("pg4", { title: "Notulen", sort_key: "a2", version: 2 }), ["title"]),
  // A content save; the saves before it raised the version without an event (at most one per 60 s), and the last editor is unknown.
  pageE("page.updated", fxPage("pg1", { version: 7, content_rev: 6, has_content: true, content_updated_at: T }), ["content"], null),
  pageE("page.updated", fxPage("pg3", { parent_id: "pg1", sort_key: "a1", version: 2 }), ["parent", "order"]),
  itemE("item.created", fxItem("e", 8)),
  // Deleting pg1 takes its sub-pages along: one event per page, the parent first.
  e("page.deleted", { id: "pg1" }, "pg1", 8),
  e("page.deleted", { id: "pg2" }, "pg2", 2),
  e("page.deleted", { id: "pg3" }, "pg3", 3),
  e("item.deleted", { id: "b", reason: "archived" }, "b", 2),
  // Restoring the batch brings back every page, parents first.
  pageE("page.restored", fxPage("pg1", { version: 9, content_rev: 6, has_content: true, content_updated_at: T })),
  pageE("page.restored", fxPage("pg2", { parent_id: "pg1", version: 3 })),
  pageE("page.restored", fxPage("pg3", { parent_id: "pg1", sort_key: "a1", version: 4 })),
  e("page.deleted", { id: "pg3" }, "pg3", 5),
  itemE("item.updated", fxItem("a", 1, { version: 3, title: "Task 1 akhir" })),
];
