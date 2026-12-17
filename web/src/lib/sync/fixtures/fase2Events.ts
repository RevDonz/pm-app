// A protocol-3 snapshot and an in-order event stream that uses every Fase 2
// event type (spec §5.0.5, §5.0.6), shaped exactly like the api's payloads
// (items.EmitItemChange, relations, attachments, statuses, cycles, modules,
// views). Fed to both the current ProjectSync and the frozen protocol-2 copy
// (legacy/ProjectSyncV2.ts): an old tab must survive it and stay correct for
// items that leave and re-enter the board.

import type { SyncEvent } from "../ProjectSync";
import type { Cycle, Item, Module, Relation, SavedView, Snapshot, Status } from "@/lib/types";

export const FX_PROJECT = "p-fx";
export const FX_ACTOR = "u-ani";

const T = "2026-12-10T03:00:00Z";

export function fxItem(id: string, n: number, over: Partial<Item> = {}): Item {
  return {
    id,
    project_id: FX_PROJECT,
    number: n,
    key: `FX-${n}`,
    type: "task",
    title: `Task ${n}`,
    has_description: false,
    description_rev: 0,
    status_id: "s-todo",
    priority: "none",
    sort_key: `a${n}`,
    due_date: null,
    assignee_ids: [],
    label_ids: [],
    created_by: FX_ACTOR,
    requester: null, requesters: [],
    bug: null,
    version: 1,
    created_at: T,
    updated_at: T,
    ...over,
  };
}

const statuses: Status[] = [
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#888888" },
  { id: "s-done", name: "Done", category: "done", position: 2, color: "#22aa22" },
];

const cycle = (id: string, version: number, over: Partial<Cycle> = {}): Cycle => ({
  id,
  project_id: FX_PROJECT,
  name: `Sprint ${id}`,
  goal: null,
  start_date: "2026-12-07",
  end_date: "2026-12-20",
  version,
  created_at: T,
  ...over,
});

const mod = (id: string, version: number): Module => ({
  id,
  project_id: FX_PROJECT,
  name: `Modul ${id}`,
  description: null,
  lead_user_id: null,
  start_date: null,
  target_date: null,
  version,
  created_at: T,
});

const view = (id: string, version: number): SavedView => ({
  id,
  project_id: FX_PROJECT,
  scope: "shared",
  owner_user_id: FX_ACTOR,
  name: `View ${id}`,
  filter: { v: 1 },
  layout: "board",
  version,
  created_at: T,
  updated_at: T,
  updated_by: FX_ACTOR,
});

const rel = (id: string, from: string, to: string): Relation => ({
  id,
  project_id: FX_PROJECT,
  kind: "blocks",
  from_item_id: from,
  to_item_id: to,
  created_at: T,
});

/** Board items a..d, intake requests n1 and n3, relation r1 (a blocks c), m1 on a. */
export const fase2Snapshot: Snapshot = {
  project: { id: FX_PROJECT, key: "FX", name: "Fixture", emoji: "🧪", is_private: false, created_at: T, archived_at: null, auto_archive_days: null },
  statuses,
  labels: [],
  members: [],
  items: [
    fxItem("a", 1, { module_ids: ["m1"] }),
    fxItem("b", 2, { status_id: "s-done" }),
    fxItem("c", 3, { status_id: "s-done" }),
    fxItem("d", 4),
  ],
  intake: [fxItem("n1", 5, { intake_state: "pending" }), fxItem("n3", 7, { intake_state: "pending" })],
  relations: [rel("r1", "a", "c")],
  cycles: [cycle("c1", 1)],
  modules: [mod("m1", 1)],
  views: [view("v1", 1)],
  seq: 10,
  protocol: 3,
};

let seq = fase2Snapshot.seq;
function e(type: string, payload: unknown, entity: string | null, version: number | null, actor: string | null = FX_ACTOR): SyncEvent {
  seq++;
  return { seq, type, entity_id: entity, version, client_mutation_id: null, actor_user_id: actor, payload };
}
const itemE = (type: string, it: Item, actor: string | null = FX_ACTOR) => e(type, it, it.id, it.version, actor);

/** In seq order, starting right after fase2Snapshot.seq. */
export const fase2Events: SyncEvent[] = [
  itemE("item.updated", fxItem("a", 1, { version: 2, module_ids: ["m1"], cycle_id: "c1", estimate_points: 3 })),
  e("relation.created", rel("r2", "a", "b"), "r2", 1),
  e("item.deleted", { id: "b", reason: "archived" }, "b", 2), // b leaves the board
  itemE("intake.created", fxItem("n2", 6, { intake_state: "pending" })),
  itemE("intake.updated", fxItem("n1", 5, { intake_state: "snoozed", intake_snoozed_until: "2026-12-20", version: 2 })),
  itemE("item.created", fxItem("n1", 5, { intake_state: "accepted", version: 3 })), // accept
  itemE("item.created", fxItem("b", 2, { status_id: "s-done", version: 3 })), // restore
  e("item.deleted", { id: "c", reason: "archived" }, "c", 2, null), // auto-archive (system)
  e("attachment.created", { attachment: { id: "f1", item_id: "a", file_name: "x.png", content_type: "image/png", size_bytes: 10, width: 1, height: 1, has_preview: true, uploader_user_id: FX_ACTOR, created_at: T }, attachment_count: 1 }, "f1", 1),
  e("status.updated", { statuses: [...statuses, { id: "s-rev", name: "Review", category: "review", position: 3, color: "#aa22aa" }] }, "s-rev", null),
  e("cycle.created", cycle("c2", 1), "c2", 1),
  e("cycle.updated", cycle("c1", 2, { goal: "Rilis" }), "c1", 2),
  e("module.created", mod("m2", 1), "m2", 1),
  e("module.updated", { ...mod("m2", 2), name: "Modul baru" }, "m2", 2),
  e("module.deleted", { id: "m1" }, "m1", null),
  e("view.created", view("v2", 1), "v2", 1),
  e("view.updated", { ...view("v2", 2), name: "Bug terbuka" }, "v2", 2),
  e("view.deleted", { id: "v1" }, "v1", null),
  itemE("intake.updated", fxItem("n2", 6, { intake_state: "declined", version: 2 })), // decline
  e("intake.deleted", { id: "n3" }, "n3", 2),
  e("relation.deleted", { id: "r2" }, "r2", 1),
  e("attachment.deleted", { id: "f1", item_id: "a", attachment_count: 0 }, "f1", 1),
  e("item.deleted", { id: "d", reason: "deleted" }, "d", 2),
  e("comment.created", { id: "k1", item_id: "a", kind: "comment", author_user_id: FX_ACTOR, requester_name: null, body: null, body_text: "ok", to_requester: false, version: 1, created_at: T, edited_at: null }, "k1", 1),
  e("project.updated", { ...fase2Snapshot.project, auto_archive_days: 30 }, FX_PROJECT, null),
  e("cycle.deleted", { id: "c2" }, "c2", null),
  itemE("item.updated", fxItem("a", 1, { version: 3, cycle_id: "c1" }), null), // system change; module_ids cleared → key absent
];

/**
 * The ids that must not be on the board once the events up to `seq` are
 * applied: intake requests until accepted (item.created), and items from
 * their item.deleted (archived or deleted) until an item.created brings them back.
 */
export function offBoardAfter(seq: number): Set<string> {
  const off = new Set((fase2Snapshot.intake ?? []).map((it) => it.id));
  for (const e of fase2Events) {
    if (e.seq > seq) break;
    const id = (e.payload as { id: string }).id;
    if (e.type.startsWith("intake.") || e.type === "item.deleted") off.add(id);
    else if (e.type === "item.created") off.delete(id);
  }
  return off;
}

/** What the stream does to the board. */
export const fase2Ids = {
  /** Archived and still archived at the end. */
  archived: ["c"],
  /** Intake requests that never reach the board. */
  intake: ["n2", "n3"],
  restored: "b",
  accepted: "n1",
  deleted: "d",
};
