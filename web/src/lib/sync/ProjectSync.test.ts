import { describe, expect, test, vi } from "vitest";
import type { Activity, Comment, Item, PageMeta, Relation, Snapshot } from "@/lib/types";
import { ProjectSync, REASON_ARCHIVED, REASON_DELETED, addComment, deletedReason, patchItem, patchPage, removeComment, removeItem, removePage, type SyncEvent } from "./ProjectSync";
import { ProjectSync as ProjectSyncV2 } from "./legacy/ProjectSyncV2";
import { ProjectSync as ProjectSyncV3 } from "./legacy/ProjectSyncV3";
import { fase2Events, fase2Ids, fase2Snapshot, offBoardAfter } from "./fixtures/fase2Events";
import { fase3Events, fase3Snapshot, fxPage } from "./fixtures/fase3Events";

const P = "p1";
const ME = "u-me";
const OTHER = "u-other";

function item(id: string, over: Partial<Item> = {}): Item {
  return {
    id,
    project_id: P,
    number: 1,
    key: "BIL-1",
    type: "task",
    title: `title ${id}`,
    has_description: false,
    description_rev: 0,
    status_id: "s-todo",
    priority: "none",
    sort_key: "a0",
    due_date: null,
    assignee_ids: [],
    label_ids: [],
    created_by: ME,
    requester: null, requesters: [],
    bug: null,
    version: 1,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    ...over,
  };
}

function comment(id: string, over: Partial<Comment> = {}): Comment {
  return {
    id,
    item_id: "i1",
    kind: "comment",
    author_user_id: OTHER,
    requester_name: null,
    body: null,
    body_text: `body ${id}`,
    to_requester: false,
    version: 1,
    created_at: "2026-12-10T00:00:00Z",
    edited_at: null,
    ...over,
  };
}

function snapshot(seq: number, items: Item[] = []): Snapshot {
  return {
    project: { id: P, key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" },
    statuses: [],
    labels: [{ id: "l1", project_id: P, name: "ops", color: "#000000" }],
    members: [],
    items,
    seq,
  };
}

function ev(seq: number, type: string, payload: unknown, over: Partial<SyncEvent> = {}): SyncEvent {
  const p = payload as { id?: string; version?: number };
  return {
    seq,
    type,
    entity_id: p?.id ?? null,
    version: p?.version ?? null,
    client_mutation_id: null,
    actor_user_id: OTHER,
    payload,
    ...over,
  };
}

function itemEv(seq: number, type: "item.created" | "item.updated", it: Item, over: Partial<SyncEvent> = {}) {
  return ev(seq, type, it, { entity_id: it.id, version: it.version, ...over });
}

function ready(items: Item[] = [item("i1")], seq = 10) {
  const s = new ProjectSync(P, ME);
  s.setSnapshot(snapshot(seq, items));
  return s;
}

describe("ProjectSync", () => {
  test("buffers events until snapshot then applies only seq > snapshot.seq", () => {
    const s = new ProjectSync(P, ME);
    expect(s.status).toBe("loading");
    s.onSubscribed(5);
    // Arrive before the snapshot: must not be applied yet.
    s.onEvent(itemEv(6, "item.updated", item("i1", { title: "from 6", version: 2 })));
    s.onEvent(itemEv(7, "item.updated", item("i1", { title: "from 7", version: 3 })));
    s.onEvent(itemEv(8, "item.created", item("i2", { version: 1 })));
    expect(s.getState().items.size).toBe(0);

    // Snapshot taken at seq 7 already contains events 6 and 7.
    s.setSnapshot(snapshot(7, [item("i1", { title: "snap", version: 3 })]));
    const st = s.getState();
    expect(s.status).toBe("ready");
    expect(st.items.get("i1")?.title).toBe("snap");
    expect(st.items.has("i2")).toBe(true);
    expect(s.lastSeq).toBe(8);
    expect(s.needsReload).toBe(false);
  });

  test("ProjectSync stores snapshot, event and confirmed items without description", () => {
    // Stored events from before the lean DTO (and a stray full DTO) still carry the doc: the store must not.
    const full = (id: string, over: Partial<Item>) => ({ ...item(id, over), has_description: true, description: { type: "doc" } }) as Item;
    const s = new ProjectSync(P, ME);
    s.setSnapshot(snapshot(10, [full("i1", { version: 1 })]));
    s.onEvent(itemEv(11, "item.created", full("i2", { version: 1 })));
    s.onEvent(itemEv(12, "item.updated", full("i1", { version: 2, description_rev: 1 })));
    s.confirm("m1", { item: full("i3", { version: 1 }) });
    const st = s.getState();
    for (const id of ["i1", "i2", "i3"]) {
      expect(st.items.get(id)).toBeDefined();
      expect(st.items.get(id)).not.toHaveProperty("description");
      expect(st.items.get(id)?.has_description).toBe(true);
    }
    expect(st.items.get("i1")?.description_rev).toBe(1);
  });

  test("ProjectSync: an old event without description_rev leaves description_rev undefined", () => {
    const s = ready([item("i1", { description_rev: 4, has_description: true })]);
    const old = { ...item("i1", { version: 2, title: "lama" }), description: null } as Record<string, unknown>;
    delete old.has_description;
    delete old.description_rev;
    s.onEvent(itemEv(11, "item.updated", old as unknown as Item));
    const it = s.getState().items.get("i1")!;
    expect(it.title).toBe("lama");
    expect(it.description_rev).toBeUndefined();
    expect(it.has_description).toBeUndefined();
    expect(it).not.toHaveProperty("description");
  });

  test("snapshot older than subscribed seq needs reload", () => {
    const s = new ProjectSync(P, ME);
    s.onSubscribed(9);
    s.setSnapshot(snapshot(7));
    expect(s.needsReload).toBe(true);
  });

  test("ignores replayed seqs and flags a gap as needing reload", () => {
    const s = ready([item("i1")], 10);
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "x", version: 2 })));
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "dup", version: 9 })));
    expect(s.getState().items.get("i1")?.title).toBe("x");
    s.onEvent(itemEv(13, "item.updated", item("i1", { title: "gap", version: 3 })));
    expect(s.needsReload).toBe(true);
    expect(s.getState().items.get("i1")?.title).toBe("x");
    expect(s.lastSeq).toBe(11);
  });

  test("drops event with version <= local version", () => {
    const s = ready([item("i1", { title: "v5", version: 5 })]);
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "stale", version: 4 })));
    s.onEvent(itemEv(12, "item.updated", item("i1", { title: "same", version: 5 })));
    expect(s.getState().items.get("i1")?.title).toBe("v5");
    s.onEvent(itemEv(13, "item.updated", item("i1", { title: "v6", version: 6 })));
    expect(s.getState().items.get("i1")?.title).toBe("v6");
    expect(s.lastSeq).toBe(13);
  });

  test("item.deleted removes the item and a stale update cannot resurrect it", () => {
    const s = ready([item("i1", { version: 2 })]);
    s.onEvent(ev(11, "item.deleted", { id: "i1" }, { entity_id: "i1", version: 3 }));
    expect(s.getState().items.has("i1")).toBe(false);
    s.onEvent(itemEv(12, "item.updated", item("i1", { version: 3 })));
    expect(s.getState().items.has("i1")).toBe(false);
  });

  test("own optimistic mutation confirmed by echo, not double-applied", () => {
    const s = ready([item("i1", { title: "a", version: 1 })]);
    // A patch that would visibly double if it were re-applied on top of the echo.
    s.applyOptimistic("m1", (st) => {
      const cur = st.items.get("i1")!;
      return patchItem("i1", { title: cur.title + "!" })(st);
    });
    expect(s.getState().items.get("i1")?.title).toBe("a!");

    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "a!", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.getState().items.get("i1")).toMatchObject({ title: "a!", version: 2 });
    expect(s.pendingCount).toBe(0);
    // HTTP success arriving after the echo is a no-op.
    s.confirm("m1");
    expect(s.getState().items.get("i1")?.title).toBe("a!");
  });

  test("confirm before echo keeps the optimistic value until the echo lands", () => {
    const s = ready([item("i1", { title: "a" })]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.confirm("m1");
    expect(s.getState().items.get("i1")?.title).toBe("b");
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.pendingCount).toBe(0);
    expect(s.getState().items.get("i1")?.title).toBe("b");
  });

  test("confirmed patch whose echo never comes expires", () => {
    vi.useFakeTimers();
    try {
      const s = ready([item("i1", { title: "a" })]);
      s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
      s.confirm("m1");
      vi.advanceTimersByTime(10_000);
      expect(s.pendingCount).toBe(0);
      expect(s.getState().items.get("i1")?.title).toBe("a");
    } finally {
      vi.useRealTimers();
    }
  });

  test("rollback restores previous state", () => {
    const s = ready([item("i1", { title: "a", status_id: "s-todo" })]);
    const before = s.getState();
    s.applyOptimistic("m1", patchItem("i1", { status_id: "s-done" }));
    expect(s.getState().items.get("i1")?.status_id).toBe("s-done");
    s.rollback("m1");
    expect(s.getState().items).toEqual(before.items);
    expect(s.getState().items.get("i1")?.status_id).toBe("s-todo");
  });

  test("stacked optimistic rollback", () => {
    const s = ready([item("i1", { title: "a", priority: "none" })]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.applyOptimistic("m2", patchItem("i1", { priority: "high" }));
    s.applyOptimistic("m3", patchItem("i1", { title: "c" }));
    expect(s.getState().items.get("i1")).toMatchObject({ title: "c", priority: "high" });

    s.rollback("m3");
    expect(s.getState().items.get("i1")).toMatchObject({ title: "b", priority: "high" });
    s.rollback("m1"); // out of order: m2 survives
    expect(s.getState().items.get("i1")).toMatchObject({ title: "a", priority: "high" });
    s.rollback("m2");
    expect(s.getState().items.get("i1")).toMatchObject({ title: "a", priority: "none" });
  });

  test("rollback keeps a remote change that landed in between", () => {
    const s = ready([item("i1", { title: "a", priority: "none" })]);
    s.applyOptimistic("m1", patchItem("i1", { title: "mine" }));
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "a", priority: "urgent", version: 2 })));
    expect(s.getState().items.get("i1")).toMatchObject({ title: "mine", priority: "urgent" });
    s.rollback("m1");
    expect(s.getState().items.get("i1")).toMatchObject({ title: "a", priority: "urgent", version: 2 });
  });

  test("project.resync sets needsReload", () => {
    const s = ready();
    expect(s.needsReload).toBe(false);
    s.onEvent(ev(11, "project.resync", { imported_items: 3 }));
    expect(s.needsReload).toBe(true);
  });

  test("project.members_changed sets needsReload", () => {
    const s = ready();
    s.onEvent(ev(11, "project.members_changed", { member_ids: [ME] }));
    expect(s.needsReload).toBe(true);
  });

  test("beginResync buffers again and a new snapshot clears needsReload", () => {
    const s = ready([item("i1", { title: "old" })]);
    s.onEvent(ev(11, "project.resync", {}));
    s.beginResync();
    expect(s.needsReload).toBe(false);
    expect(s.getState().items.get("i1")?.title).toBe("old"); // last good board stays visible
    s.onSubscribed(20);
    s.onEvent(itemEv(21, "item.created", item("i9")));
    s.setSnapshot(snapshot(20, [item("i1", { title: "new", version: 4 })]));
    expect(s.getState().items.get("i1")?.title).toBe("new");
    expect(s.getState().items.has("i9")).toBe(true);
    expect(s.lastSeq).toBe(21);
  });

  test("comment event with version <= local is dropped", () => {
    const s = ready();
    s.onEvent(ev(11, "comment.created", comment("c1", { body_text: "v1", version: 1 })));
    s.onEvent(ev(12, "comment.updated", comment("c1", { body_text: "v3", version: 3 })));
    s.onEvent(ev(13, "comment.updated", comment("c1", { body_text: "v2", version: 2 })));
    s.onEvent(ev(14, "comment.updated", comment("c1", { body_text: "v3 again", version: 3 })));
    expect(s.getState().comments.get("c1")?.body_text).toBe("v3");
    s.onEvent(ev(15, "comment.deleted", { id: "c1", item_id: "i1" }, { entity_id: "c1", version: 4 }));
    expect(s.getState().comments.has("c1")).toBe(false);
    s.onEvent(ev(16, "comment.updated", comment("c1", { version: 4 })));
    expect(s.getState().comments.has("c1")).toBe(false);
  });

  test("activity before item.created is kept", () => {
    const s = ready([]);
    const act: Activity = {
      id: "a1",
      item_id: "i7",
      actor_user_id: OTHER,
      actor_label: null,
      kind: "created",
      data: null,
      created_at: "2026-12-10T00:00:00Z",
    };
    s.onEvent(ev(11, "activity.created", act, { entity_id: "a1", version: 1 }));
    s.onEvent(itemEv(12, "item.created", item("i7")));
    s.onEvent(ev(13, "activity.created", act, { entity_id: "a1", version: 1 })); // duplicate id is ignored
    expect(s.getState().items.has("i7")).toBe(true);
    expect(s.getState().activity.get("i7")?.map((a) => a.id)).toEqual(["a1"]);
  });

  test("label and project events update the snapshot parts", () => {
    const s = ready([item("i1", { label_ids: ["l1", "l2"] })]);
    s.onEvent(ev(11, "label.created", { id: "l2", project_id: P, name: "ux", color: "#111111" }));
    s.onEvent(ev(12, "label.updated", { id: "l1", project_id: P, name: "ops2", color: "#000000" }));
    expect(s.getState().labels.map((l) => l.name)).toEqual(["ops2", "ux"]);
    s.onEvent(ev(13, "label.deleted", { id: "l1" }));
    expect(s.getState().labels.map((l) => l.id)).toEqual(["l2"]);
    expect(s.getState().items.get("i1")?.label_ids).toEqual(["l2"]);
    s.onEvent(ev(14, "project.updated", { ...snapshot(0).project, name: "Tagihan" }));
    expect(s.getState().project?.name).toBe("Tagihan");
  });

  test("markForbidden sets status and ignores further events", () => {
    const s = ready([item("i1", { title: "a" })]);
    s.markForbidden();
    expect(s.status).toBe("forbidden");
    expect(s.getState().status).toBe("forbidden");
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "b", version: 2 })));
    expect(s.getState().items.get("i1")?.title).toBe("a");
  });

  test("notifies listeners and reports remote changes only for other actors", () => {
    const s = ready([item("i1")]);
    const listener = vi.fn();
    const remote = vi.fn();
    s.subscribe(listener);
    s.onRemoteChange(remote);
    s.onEvent(itemEv(11, "item.updated", item("i1", { version: 2 }), { actor_user_id: OTHER }));
    s.onEvent(itemEv(12, "item.updated", item("i1", { version: 3 }), { actor_user_id: ME }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote.mock.calls[0][0]).toMatchObject({ seq: 11, entity_id: "i1" });
  });

  test("an echo that arrives with a gap confirms its patch once the reload lands", () => {
    const s = ready([item("i1", { title: "a" })]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    // seq 12 after lastSeq 10: a gap, so the echo cannot be applied.
    s.onEvent(itemEv(12, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.needsReload).toBe(true);
    expect(s.getState().items.get("i1")?.title).toBe("b"); // no snap-back while reloading
    s.beginResync();
    s.onSubscribed(12);
    s.setSnapshot(snapshot(12, [item("i1", { title: "b", version: 2 })]));
    expect(s.pendingCount).toBe(0);
    expect(s.getState().items.get("i1")?.title).toBe("b");
  });

  test("an echo buffered during a reload that is restarted still confirms its patch", () => {
    const s = ready([item("i1", { title: "a" })]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.beginResync();
    s.onEvent(itemEv(11, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    s.beginResync(); // e.g. a second resync_required: the buffer is discarded
    s.setSnapshot(snapshot(11, [item("i1", { title: "b", version: 2 })]));
    expect(s.pendingCount).toBe(0);
  });

  test("an echo seen after needsReload is set confirms at the next snapshot", () => {
    const s = new ProjectSync(P, ME);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.onSubscribed(9);
    s.onEvent(itemEv(10, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    s.setSnapshot(snapshot(7, [item("i1", { title: "a" })])); // older than subscribed: needsReload
    expect(s.needsReload).toBe(true);
    expect(s.pendingCount).toBe(1);
    s.beginResync();
    s.setSnapshot(snapshot(10, [item("i1", { title: "b", version: 2 })]));
    expect(s.pendingCount).toBe(0);
  });

  test("HTTP success while the socket is down: confirm with the DTO never snaps back", () => {
    vi.useFakeTimers();
    try {
      const s = ready([item("i1", { title: "a" })]);
      s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
      s.confirm("m1", { item: item("i1", { title: "b", version: 2 }) });
      expect(s.pendingCount).toBe(0);
      expect(s.getState().items.get("i1")).toMatchObject({ title: "b", version: 2 });
      vi.advanceTimersByTime(60_000);
      expect(s.getState().items.get("i1")?.title).toBe("b");
      // The echo replayed after reconnecting is a no-op.
      s.onEvent(itemEv(11, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
      expect(s.getState().items.get("i1")).toMatchObject({ title: "b", version: 2 });
      // A stale DTO (a newer remote change already landed) does not roll back.
      s.onEvent(itemEv(12, "item.updated", item("i1", { title: "remote", version: 3 })));
      s.confirm("m2", { item: item("i1", { title: "b", version: 2 }) });
      expect(s.getState().items.get("i1")?.title).toBe("remote");
    } finally {
      vi.useRealTimers();
    }
  });

  test("optimistic patch held across a resync", () => {
    const s = ready([item("i1", { title: "a", priority: "none" })]);
    s.applyOptimistic("m1", patchItem("i1", { priority: "urgent" }));
    s.beginResync();
    expect(s.getState().items.get("i1")?.priority).toBe("urgent");
    s.setSnapshot(snapshot(20, [item("i1", { title: "renamed", priority: "none", version: 5 })]));
    expect(s.getState().items.get("i1")).toMatchObject({ title: "renamed", priority: "urgent" });
    expect(s.pendingCount).toBe(1);
    s.onEvent(itemEv(21, "item.updated", item("i1", { title: "renamed", priority: "urgent", version: 6 }), { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.pendingCount).toBe(0);
    expect(s.getState().items.get("i1")).toMatchObject({ priority: "urgent", version: 6 });
  });

  test("resyncing while a reload is in flight; markError after repeated failures", () => {
    const s = new ProjectSync(P, ME);
    expect(s.getState().resyncing).toBe(false); // first load is "loading", not resyncing
    s.setSnapshot(snapshot(10, [item("i1")]));
    expect(s.getState().resyncing).toBe(false);
    s.beginResync();
    expect(s.getState()).toMatchObject({ resyncing: true, status: "ready" });
    expect(s.getState().items.has("i1")).toBe(true); // last good board stays
    s.markError();
    expect(s.getState()).toMatchObject({ resyncing: true, status: "error" });
    s.setSnapshot(snapshot(12, [item("i1")]));
    expect(s.getState()).toMatchObject({ resyncing: false, status: "ready" });
    s.markError(); // ignored while live
    expect(s.status).toBe("ready");
  });

  test("a reload clears comments, activity and comment tombstones; seeding is version-guarded", () => {
    const s = ready([item("i1")]);
    s.onEvent(ev(11, "comment.created", comment("c1", { body_text: "v3", version: 3 })));
    s.onEvent(ev(12, "comment.created", comment("c2", { version: 1 })));
    s.onEvent(ev(13, "comment.deleted", { id: "c2", item_id: "i1" }, { entity_id: "c2", version: 4 }));
    s.onEvent(ev(14, "activity.created", { id: "a1", item_id: "i1", actor_user_id: OTHER, actor_label: null, kind: "x", data: null, created_at: "" }));
    s.beginResync();
    s.setSnapshot(snapshot(20, [item("i1")]));
    expect(s.getState().comments.size).toBe(0);
    expect(s.getState().activity.size).toBe(0);
    // After a DB restore, versions can be lower than what was seen before.
    s.onEvent(ev(21, "comment.created", comment("c2", { body_text: "back", version: 2 })));
    s.onEvent(ev(22, "comment.updated", comment("c1", { body_text: "restored", version: 2 })));
    expect(s.getState().comments.get("c2")?.body_text).toBe("back");
    expect(s.getState().comments.get("c1")?.body_text).toBe("restored");

    // Seeding from GET /items/{id} never rolls back newer state or resurrects a delete.
    s.onEvent(ev(23, "comment.deleted", { id: "c2", item_id: "i1" }, { entity_id: "c2", version: 3 }));
    const a0 = { id: "a0", item_id: "i1", actor_user_id: OTHER, actor_label: null, kind: "created", data: null, created_at: "" };
    s.seedItemDetail("i1", {
      comments: [comment("c1", { body_text: "old", version: 1 }), comment("c2", { version: 2 }), comment("c3", { version: 1 })],
      activity: [a0],
    });
    const st = s.getState();
    expect(st.comments.get("c1")?.body_text).toBe("restored");
    expect(st.comments.has("c2")).toBe(false);
    expect(st.comments.has("c3")).toBe(true);
    expect(st.activity.get("i1")?.map((a) => a.id)).toEqual(["a0"]);
  });

  test.each([
    ["a", "b"],
    ["b", "a"],
  ])("two actors move the same card concurrently: both converge to the last server version (%s commits first)", (first, second) => {
    const col: Record<string, string> = { a: "s-a", b: "s-b" };
    const clients = { a: new ProjectSync(P, "a"), b: new ProjectSync(P, "b") };
    for (const c of Object.values(clients)) c.setSnapshot(snapshot(10, [item("i1", { status_id: "s-todo" })]));
    clients.a.applyOptimistic("cm-a", patchItem("i1", { status_id: col.a }));
    clients.b.applyOptimistic("cm-b", patchItem("i1", { status_id: col.b }));

    // The server serialises: `first` gets version 2, `second` version 3.
    const e1 = itemEv(11, "item.updated", item("i1", { status_id: col[first], version: 2 }), { client_mutation_id: `cm-${first}`, actor_user_id: first });
    const e2 = itemEv(12, "item.updated", item("i1", { status_id: col[second], version: 3 }), { client_mutation_id: `cm-${second}`, actor_user_id: second });
    // The first committer gets its HTTP response before any echo.
    clients[first as "a" | "b"].confirm(`cm-${first}`, { item: e1.payload as Item });
    for (const c of Object.values(clients)) c.onEvent(e1);
    // In between, the second committer still sees its own pending move.
    expect(clients[second as "a" | "b"].getState().items.get("i1")?.status_id).toBe(col[second]);
    for (const c of Object.values(clients)) c.onEvent(e2);
    clients[second as "a" | "b"].confirm(`cm-${second}`, { item: e2.payload as Item });

    const fa = clients.a.getState().items.get("i1");
    const fb = clients.b.getState().items.get("i1");
    expect(fa).toEqual(fb);
    expect(fa).toMatchObject({ status_id: col[second], version: 3 });
    expect(clients.a.pendingCount + clients.b.pendingCount).toBe(0);
  });

  test("a recorded echo is dropped only by a snapshot at or after its seq", () => {
    const s = new ProjectSync(P, ME);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.onSubscribed(9);
    s.onEvent(itemEv(10, "item.updated", item("i1", { title: "b", version: 2 }), { client_mutation_id: "m1", actor_user_id: ME }));
    s.setSnapshot(snapshot(7, [item("i1", { title: "a" })])); // older than the subscription: reload pending
    s.beginResync();
    s.setSnapshot(snapshot(9, [item("i1", { title: "a" })])); // still older than the echo (seq 10)
    expect(s.pendingCount).toBe(1);
    expect(s.getState().items.get("i1")?.title).toBe("b");
    s.beginResync();
    s.setSnapshot(snapshot(10, [item("i1", { title: "b", version: 2 })]));
    expect(s.pendingCount).toBe(0);
  });

  test("after a reload, no response resurrects an item deleted elsewhere; item.created brings it back, item.updated does not", () => {
    const s = ready([item("i1", { version: 2 }), item("i2")]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.beginResync();
    s.setSnapshot(snapshot(20, [item("i2")])); // i1 was deleted meanwhile
    s.confirm("m1", { item: item("i1", { title: "b", version: 2 }) });
    expect(s.getState().items.has("i1")).toBe(false);
    expect(s.pendingCount).toBe(0);
    // Nor one above the version this tab knew: an own move that reached the server before the delete.
    s.confirm("m2", { item: item("i1", { title: "c", version: 3 }) });
    s.onEvent(itemEv(21, "item.updated", item("i1", { version: 3 })));
    expect(s.getState().items.has("i1")).toBe(false);
    s.onEvent(itemEv(22, "item.created", item("i1", { version: 5 }))); // it was archived, and is restored
    expect(s.getState().items.get("i1")?.version).toBe(5);
  });

  test("an intake request missing from a snapshot (declined elsewhere) comes back when it is reopened", () => {
    const s = new ProjectSync(P, ME);
    const req = (version: number) => item("n1", { intake_state: "pending", version });
    s.setSnapshot({ ...snapshot(10), protocol: 3, intake: [req(1)] });
    s.beginResync();
    s.setSnapshot({ ...snapshot(20), protocol: 3, intake: [] });
    s.confirm("late", { item: req(2) });
    expect(s.getState().intake.size).toBe(0);
    s.onEvent(ev(21, "intake.updated", req(4), { entity_id: "n1", version: 4 }));
    expect(s.getState().intake.get("n1")?.version).toBe(4);
  });

  test("an own new task survives an older snapshot that lands after its create response", () => {
    const s = ready([item("i1")]);
    s.beginResync();
    s.confirm("m1", { item: item("n1", { version: 1 }) }); // the response beats the snapshot, which was read before the create
    s.onEvent(itemEv(21, "item.created", item("n1", { version: 1 }), { client_mutation_id: "m1", actor_user_id: ME }));
    s.setSnapshot(snapshot(20, [item("i1")]));
    expect(s.getState().items.has("n1")).toBe(true);
    s.onEvent(itemEv(22, "item.updated", item("n1", { version: 2, title: "v2" })));
    expect(s.getState().items.get("n1")?.title).toBe("v2");
  });

  test("a stale create response cannot bring back an item that an event deleted before the reload", () => {
    const s = ready([item("i1", { version: 1 })]);
    s.onEvent(ev(11, "item.deleted", { id: "i1", version: 2 }, { version: 2 }));
    s.beginResync();
    s.setSnapshot(snapshot(15, []));
    s.confirm("m1", { item: item("i1", { version: 1 }) });
    expect(s.getState().items.has("i1")).toBe(false);
  });

  test("a create response for an item the snapshot predates is taken", () => {
    const s = ready([]);
    s.beginResync();
    s.setSnapshot(snapshot(20, []));
    s.confirm("m1", { item: item("n1", { version: 1 }) });
    expect(s.getState().items.has("n1")).toBe(true);
  });

  test("a replayed echo (seq <= lastSeq) with a pending cmid removes the patch, so a create never shows twice", () => {
    const s = ready([item("real", { title: "Baru" })], 10);
    const tmp = item("tmp", { title: "Baru" });
    s.applyOptimistic("m1", (st) => ({ ...st, items: new Map(st.items).set("tmp", tmp) }));
    expect([...s.getState().items.keys()].sort()).toEqual(["real", "tmp"]);
    s.onEvent(itemEv(9, "item.created", item("real", { title: "Baru" }), { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.pendingCount).toBe(0);
    expect([...s.getState().items.keys()]).toEqual(["real"]);
  });

  test("a snapshot that contains a tombstoned item clears the tombstone (DB restored from backup)", () => {
    const s = ready([item("i1", { version: 2 })]);
    s.onEvent(ev(11, "item.deleted", { id: "i1" }, { entity_id: "i1", version: 5 }));
    expect(s.getState().items.has("i1")).toBe(false);
    // After a restore the item is back, at an older version than the tombstone.
    s.beginResync();
    s.setSnapshot(snapshot(1_000_020, [item("i1", { title: "restored", version: 3 })]));
    expect(s.getState().items.get("i1")?.title).toBe("restored");
    // Its next real updates (versions 4, 5) must apply, not be dropped as stale.
    s.onEvent(itemEv(1_000_021, "item.updated", item("i1", { title: "v4", version: 4 })));
    expect(s.getState().items.get("i1")?.title).toBe("v4");
    s.onEvent(itemEv(1_000_022, "item.updated", item("i1", { title: "v5", version: 5 })));
    expect(s.getState().items.get("i1")?.title).toBe("v5");
  });

  test("a snapshot clears comment tombstones", () => {
    const s = ready([item("i1")]);
    s.onEvent(ev(11, "comment.created", comment("c1", { version: 1 }), { entity_id: "c1", version: 1 }));
    s.onEvent(ev(12, "comment.deleted", { id: "c1", item_id: "i1" }, { entity_id: "c1", version: 4 }));
    s.beginResync();
    s.setSnapshot(snapshot(30, [item("i1")]));
    s.seedItemDetail("i1", { comments: [comment("c1", { body_text: "restored", version: 2 })] });
    expect(s.getState().comments.get("c1")?.body_text).toBe("restored");
  });

  test("getState is referentially stable between changes", () => {
    const s = ready();
    expect(s.getState()).toBe(s.getState());
  });
});

describe("comment patches", () => {
  const snap: Snapshot = { project: { id: P, key: "BIL", name: "B", emoji: "x", is_private: false, created_at: "2026-12-10T00:00:00Z" }, statuses: [], labels: [], members: [], items: [item("i1")], seq: 10 };

  test("addComment shows a temp comment until its echo or response replaces it, rollback drops it", () => {
    const s = new ProjectSync(P, ME);
    s.setSnapshot(snap);
    s.applyOptimistic("m1", addComment(comment("temp-m1", { version: 0 })));
    expect(s.getState().comments.has("temp-m1")).toBe(true);
    s.confirm("m1", { comment: comment("c1") });
    expect([...s.getState().comments.keys()]).toEqual(["c1"]);

    s.applyOptimistic("m2", addComment(comment("temp-m2", { version: 0 })));
    s.rollback("m2");
    expect([...s.getState().comments.keys()]).toEqual(["c1"]);

    // The echo (same mutation id) arriving before the response also swaps it.
    s.applyOptimistic("m3", addComment(comment("temp-m3", { version: 0 })));
    s.onEvent({ seq: 11, type: "comment.created", entity_id: "c3", version: 1, client_mutation_id: "m3", actor_user_id: ME, payload: comment("c3") });
    expect([...s.getState().comments.keys()].sort()).toEqual(["c1", "c3"]);
  });

  test("removeComment hides a comment optimistically and rolls back", () => {
    const s = new ProjectSync(P, ME);
    s.setSnapshot(snap);
    s.seedItemDetail("i1", { comments: [comment("c1")] });
    s.applyOptimistic("d1", removeComment("c1"));
    expect(s.getState().comments.has("c1")).toBe(false);
    s.rollback("d1");
    expect(s.getState().comments.has("c1")).toBe(true);
  });
});

describe("protocol 3", () => {
  const rel = (id: string, from: string, to: string): Relation => ({
    id,
    project_id: P,
    kind: "blocks",
    from_item_id: from,
    to_item_id: to,
    created_at: "2026-12-10T00:00:00Z",
  });

  function ready3(over: Partial<Snapshot> = {}, seq = 10) {
    const s = new ProjectSync(P, ME);
    s.setSnapshot({ ...snapshot(seq, [item("i1"), item("i2")]), protocol: 3, ...over });
    return s;
  }
  const deleted = (seq: number, id: string, version: number, reason?: string, over: Partial<SyncEvent> = {}) =>
    ev(seq, "item.deleted", reason === undefined ? { id } : { id, reason }, { entity_id: id, version, ...over });

  test("deletedReason: archived, deleted, and missing or unknown read as deleted", () => {
    expect(REASON_ARCHIVED).toBe("archived");
    expect(REASON_DELETED).toBe("deleted");
    expect(deletedReason({ id: "x", reason: "archived" })).toBe("archived");
    expect(deletedReason({ id: "x", reason: "deleted" })).toBe("deleted");
    expect(deletedReason({ id: "x" })).toBe("deleted");
    expect(deletedReason({ id: "x", reason: "something" })).toBe("deleted");
    expect(deletedReason(null)).toBe("deleted");
    expect(deletedReason("archived")).toBe("deleted");
  });

  test("archive then unarchive: item.deleted reason archived drops the card and keeps its relations; item.created with the higher version brings it back", () => {
    const s = ready3({ relations: [rel("r1", "i1", "i2")] });
    s.onEvent(deleted(11, "i1", 2, "archived"));
    expect(s.getState().items.has("i1")).toBe(false);
    expect(s.getState().relations.has("r1")).toBe(true);
    // A stale update at or below the archive version cannot bring it back.
    s.onEvent(itemEv(12, "item.updated", item("i1", { version: 2 })));
    expect(s.getState().items.has("i1")).toBe(false);
    s.onEvent(itemEv(13, "item.created", item("i1", { version: 3, title: "kembali" })));
    expect(s.getState().items.get("i1")).toMatchObject({ version: 3, title: "kembali" });
    expect(s.getState().relations.has("r1")).toBe(true);
    expect(s.lastSeq).toBe(13);
  });

  test("archive response before its echo, and echo before response: base.items never holds an archived DTO; versions stay monotonic", () => {
    // Response {id, version} first, then the echo.
    const a = ready3();
    a.applyOptimistic("m1", removeItem("i1"));
    expect(a.getState().items.has("i1")).toBe(false);
    a.confirm("m1", { removed: { id: "i1", version: 2 } });
    expect(a.pendingCount).toBe(0);
    expect(a.getState().items.has("i1")).toBe(false);
    // A late PATCH response from before the archive cannot revive it.
    a.confirm("old", { item: item("i1", { version: 2 }) });
    expect(a.getState().items.has("i1")).toBe(false);
    a.onEvent(deleted(11, "i1", 2, "archived", { client_mutation_id: "m1", actor_user_id: ME }));
    expect(a.getState().items.has("i1")).toBe(false);
    a.onEvent(itemEv(12, "item.created", item("i1", { version: 3 })));
    expect(a.getState().items.get("i1")?.version).toBe(3);

    // Echo first, then the response.
    const b = ready3();
    b.applyOptimistic("m1", removeItem("i1"));
    b.onEvent(deleted(11, "i1", 2, "archived", { client_mutation_id: "m1", actor_user_id: ME }));
    expect(b.pendingCount).toBe(0);
    expect(b.getState().items.has("i1")).toBe(false);
    b.confirm("m1", { removed: { id: "i1", version: 2 } });
    expect(b.getState().items.has("i1")).toBe(false);
    // The restore's echo lands before the archive's late response: the response is older and changes nothing.
    b.onEvent(itemEv(12, "item.created", item("i1", { version: 3 })));
    b.confirm("late", { removed: { id: "i1", version: 2 } });
    expect(b.getState().items.get("i1")?.version).toBe(3);
  });

  test("accept intake: item.created moves the item from intake to items", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending", version: 1 })] });
    expect(s.getState().intake.has("n1")).toBe(true);
    expect(s.getState().items.has("n1")).toBe(false);
    s.onEvent(itemEv(11, "item.created", item("n1", { intake_state: "accepted", version: 2 })));
    expect(s.getState().intake.has("n1")).toBe(false);
    expect(s.getState().items.get("n1")).toMatchObject({ version: 2, intake_state: "accepted" });
  });

  test("intake.created/updated keep the intake map version-checked; a declined request leaves it", () => {
    const s = ready3();
    s.onEvent(itemEv(11, "intake.created" as "item.created", item("n1", { intake_state: "pending", version: 1 })));
    expect(s.getState().intake.get("n1")?.intake_state).toBe("pending");
    expect(s.getState().items.has("n1")).toBe(false);
    s.onEvent(itemEv(12, "intake.updated" as "item.created", item("n1", { intake_state: "snoozed", intake_snoozed_until: "2026-12-20", version: 3 })));
    s.onEvent(itemEv(13, "intake.updated" as "item.created", item("n1", { intake_state: "pending", version: 2 }))); // stale
    expect(s.getState().intake.get("n1")).toMatchObject({ intake_state: "snoozed", version: 3 });
    s.onEvent(itemEv(14, "intake.updated" as "item.created", item("n1", { intake_state: "declined", version: 4 })));
    expect(s.getState().intake.has("n1")).toBe(false);
    // Reopened (a requester reply) at a higher version: back in the list.
    s.onEvent(itemEv(15, "intake.updated" as "item.created", item("n1", { intake_state: "pending", version: 5 })));
    expect(s.getState().intake.get("n1")?.version).toBe(5);
  });

  test("item.deleted without reason is read as deleted and drops relations touching the id", () => {
    const s = ready3({ relations: [rel("r1", "i1", "i2"), rel("r2", "i2", "x-archived"), rel("r3", "x-archived", "i1")] });
    s.onEvent(deleted(11, "i1", 2));
    expect(s.getState().items.has("i1")).toBe(false);
    expect([...s.getState().relations.keys()]).toEqual(["r2"]);
    // An archived item (not in the store) deleted for good: its relations go too.
    s.onEvent(deleted(12, "x-archived", 5, "deleted"));
    expect(s.getState().relations.size).toBe(0);
  });

  test("intake.deleted drops the intake item and its relations", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending" })], relations: [rel("r1", "n1", "i1"), rel("r2", "i1", "i2")] });
    s.onEvent(ev(11, "intake.deleted", { id: "n1" }, { entity_id: "n1", version: 2 }));
    expect(s.getState().intake.has("n1")).toBe(false);
    expect([...s.getState().relations.keys()]).toEqual(["r2"]);
    // A late create response for it cannot bring it back.
    s.confirm("late", { item: item("n1", { version: 2 }) });
    expect(s.getState().items.has("n1")).toBe(false);
  });

  test("relation.created and relation.deleted", () => {
    const s = ready3();
    s.onEvent(ev(11, "relation.created", rel("r1", "i1", "i2"), { entity_id: "r1", version: 1 }));
    expect(s.getState().relations.get("r1")).toMatchObject({ from_item_id: "i1", to_item_id: "i2" });
    s.onEvent(ev(12, "relation.deleted", { id: "r1" }, { entity_id: "r1", version: 1 }));
    expect(s.getState().relations.size).toBe(0);
  });

  test("status.updated replaces the ordered status list", () => {
    const s = ready3({ statuses: [{ id: "s1", name: "To Do", category: "unstarted", position: 1, color: "#000" }] });
    const next = [
      { id: "s2", name: "Backlog", category: "backlog" as const, position: 1, color: "#111" },
      { id: "s1", name: "Antre", category: "unstarted" as const, position: 2, color: "#000" },
    ];
    s.onEvent(ev(11, "status.updated", { statuses: next }, { entity_id: "s2" }));
    expect(s.getState().statuses).toEqual(next);
  });

  test("attachment.created sets attachment_count without changing version", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending", version: 4 })] });
    const att = (itemId: string) => ({ id: "f1", item_id: itemId, file_name: "a.png", content_type: "image/png", size_bytes: 1, width: null, height: null, has_preview: false, uploader_user_id: OTHER, created_at: "2026-12-10T00:00:00Z" });
    s.onEvent(ev(11, "attachment.created", { attachment: att("i1"), attachment_count: 1 }, { entity_id: "f1", version: 1 }));
    expect(s.getState().items.get("i1")).toMatchObject({ attachment_count: 1, version: 1 });
    s.onEvent(ev(12, "attachment.created", { attachment: att("n1"), attachment_count: 2 }, { entity_id: "f2", version: 1 }));
    expect(s.getState().intake.get("n1")).toMatchObject({ attachment_count: 2, version: 4 });
    s.onEvent(ev(13, "attachment.deleted", { id: "f1", item_id: "i1", attachment_count: 0 }, { entity_id: "f1", version: 1 }));
    expect(s.getState().items.get("i1")).toMatchObject({ attachment_count: 0, version: 1 });
    // The next item update (same version rule as always) still applies.
    s.onEvent(itemEv(14, "item.updated", item("i1", { version: 2, title: "baru" })));
    expect(s.getState().items.get("i1")?.title).toBe("baru");
  });

  test("an item.updated that clears an optional field replaces the item", () => {
    const s = ready3();
    s.onEvent(itemEv(11, "item.updated", item("i1", { version: 2, cycle_id: "c1", estimate_points: 3, module_ids: ["m1"] })));
    s.onEvent(itemEv(12, "item.updated", item("i1", { version: 3 })));
    const it = s.getState().items.get("i1")!;
    expect("cycle_id" in it || "estimate_points" in it || "module_ids" in it).toBe(false);
  });

  test("module.deleted removes the id from every item's module_ids", () => {
    const s = ready3({
      items: [item("i1", { module_ids: ["m1", "m2"], version: 3 }), item("i2", { module_ids: ["m2"] })],
      intake: [item("n1", { intake_state: "pending", module_ids: ["m1"] })],
      modules: [
        { id: "m1", project_id: P, name: "A", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-10T00:00:00Z" },
        { id: "m2", project_id: P, name: "B", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-10T00:00:00Z" },
      ],
    });
    s.onEvent(ev(11, "module.deleted", { id: "m1" }, { entity_id: "m1" }));
    const st = s.getState();
    expect([...st.modules.keys()]).toEqual(["m2"]);
    expect(st.items.get("i1")).toMatchObject({ module_ids: ["m2"], version: 3 });
    expect(st.items.get("i2")?.module_ids).toEqual(["m2"]);
    expect(st.intake.get("n1")?.module_ids).toEqual([]);
  });

  test("cycle, module and view events keep their maps, version-checked", () => {
    const s = ready3();
    const cyc = (version: number, name: string) => ({ id: "c1", project_id: P, name, goal: null, start_date: "2026-12-07", end_date: "2026-12-20", version, created_at: "2026-12-10T00:00:00Z" });
    s.onEvent(ev(11, "cycle.created", cyc(1, "S1"), { entity_id: "c1", version: 1 }));
    s.onEvent(ev(12, "cycle.updated", cyc(3, "S1b"), { entity_id: "c1", version: 3 }));
    s.onEvent(ev(13, "cycle.updated", cyc(2, "stale"), { entity_id: "c1", version: 2 }));
    expect(s.getState().cycles.get("c1")?.name).toBe("S1b");
    s.onEvent(ev(14, "cycle.deleted", { id: "c1" }, { entity_id: "c1" }));
    expect(s.getState().cycles.size).toBe(0);

    const mod = { id: "m1", project_id: P, name: "M", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-10T00:00:00Z" };
    s.onEvent(ev(15, "module.created", mod, { entity_id: "m1", version: 1 }));
    s.onEvent(ev(16, "module.updated", { ...mod, name: "M2", version: 2 }, { entity_id: "m1", version: 2 }));
    expect(s.getState().modules.get("m1")?.name).toBe("M2");

    const view = { id: "v1", project_id: P, scope: "shared" as const, owner_user_id: OTHER, name: "V", filter: { v: 1 }, layout: "list" as const, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", updated_by: OTHER };
    s.onEvent(ev(17, "view.created", view, { entity_id: "v1", version: 1 }));
    s.onEvent(ev(18, "view.updated", { ...view, name: "V2", version: 2 }, { entity_id: "v1", version: 2 }));
    expect(s.getState().views.get("v1")?.name).toBe("V2");
    s.onEvent(ev(19, "view.deleted", { id: "v1" }, { entity_id: "v1" }));
    expect(s.getState().views.size).toBe(0);
    expect(s.lastSeq).toBe(19);
  });

  test("project.updated carries archived_at and auto_archive_days", () => {
    const s = ready3();
    s.onEvent(ev(11, "project.updated", { ...snapshot(0).project, archived_at: "2026-12-11T01:00:00Z", auto_archive_days: 30 }));
    expect(s.getState().project).toMatchObject({ archived_at: "2026-12-11T01:00:00Z", auto_archive_days: 30 });
  });

  test("confirm routes a response DTO by its place: intake stays in intake, archived never enters items, declined leaves intake", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending", version: 1 }), item("n2", { intake_state: "pending", version: 1 })] });
    // A PATCH on an intake request answers its (lean) DTO.
    s.applyOptimistic("m1", patchItem("n1", { title: "baru" }));
    expect(s.getState().intake.get("n1")?.title).toBe("baru"); // the patch helper finds intake items too
    s.confirm("m1", { item: item("n1", { intake_state: "pending", version: 2, title: "baru" }) });
    expect(s.getState().items.has("n1")).toBe(false);
    expect(s.getState().intake.get("n1")).toMatchObject({ version: 2, title: "baru" });
    // A DTO of an archived item (lookup, archive page, a 409 body) never reaches the board.
    s.confirm("m2", { item: item("i1", { version: 5, archived_at: "2026-12-11T01:00:00Z" }) });
    expect(s.getState().items.has("i1")).toBe(false);
    s.onEvent(itemEv(11, "item.updated", item("i1", { version: 5 })));
    expect(s.getState().items.has("i1")).toBe(false);
    // A declined DTO takes the request off the intake list.
    s.confirm("m3", { item: item("n2", { intake_state: "declined", version: 2 }) });
    expect(s.getState().intake.has("n2")).toBe(false);
    expect(s.getState().items.has("n2")).toBe(false);
    // An accepted one is a board item.
    s.confirm("m4", { item: item("n1", { intake_state: "accepted", version: 3 }) });
    expect(s.getState().intake.has("n1")).toBe(false);
    expect(s.getState().items.get("n1")?.version).toBe(3);
  });

  test("removeItem hides an intake request optimistically and rolls back", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending" })] });
    s.applyOptimistic("m1", removeItem("n1"));
    expect(s.getState().intake.has("n1")).toBe(false);
    s.rollback("m1");
    expect(s.getState().intake.has("n1")).toBe(true);
  });

  test("label.deleted strips the label from board items and intake requests", () => {
    const s = ready3({ items: [item("i1", { label_ids: ["l1", "l2"] })], intake: [item("n1", { intake_state: "pending", label_ids: ["l1"], version: 4 })] });
    s.onEvent(ev(11, "label.deleted", { id: "l1" }, { entity_id: "l1" }));
    expect(s.getState().items.get("i1")?.label_ids).toEqual(["l2"]);
    expect(s.getState().intake.get("n1")).toMatchObject({ label_ids: [], version: 4 });
  });

  test("item.deleted at or below the version held in intake is stale", () => {
    const s = ready3({ intake: [item("n1", { intake_state: "pending", version: 3 })] });
    s.onEvent(deleted(11, "n1", 2, "deleted"));
    expect(s.getState().intake.has("n1")).toBe(true);
  });

  test("protocol-2 snapshot: fase2 is false and the new maps are empty", () => {
    const s = ready();
    const st = s.getState();
    expect(st.fase2).toBe(false);
    for (const m of [st.intake, st.relations, st.cycles, st.modules, st.views]) expect(m.size).toBe(0);
    expect(ready3().getState().fase2).toBe(true);
    expect(ready3({ protocol: 4 }).getState().fase2).toBe(true);
  });

  test("a reload replaces the Fase 2 maps; an intake item gone from the snapshot is tombstoned", () => {
    const s = ready3({
      intake: [item("n1", { intake_state: "pending", version: 2 })],
      relations: [rel("r1", "i1", "i2")],
      cycles: [{ id: "c1", project_id: P, name: "S", goal: null, start_date: "2026-12-07", end_date: "2026-12-20", version: 1, created_at: "2026-12-10T00:00:00Z" }],
      modules: [{ id: "m1", project_id: P, name: "M", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "2026-12-10T00:00:00Z" }],
      views: [{ id: "v1", project_id: P, scope: "shared", owner_user_id: OTHER, name: "V", filter: { v: 1 }, layout: "list", version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", updated_by: OTHER }],
    });
    expect(s.getState().fase2).toBe(true);
    s.beginResync();
    // Rolled back to a 1.1 api: no Fase 2 keys, protocol 2.
    s.setSnapshot({ ...snapshot(20, [item("i1"), item("i2")]), protocol: 2 });
    const st = s.getState();
    for (const m of [st.intake, st.relations, st.cycles, st.modules, st.views]) expect(m.size).toBe(0);
    expect(st.fase2).toBe(false);
    s.confirm("late", { item: item("n1", { version: 2 }) });
    expect(s.getState().items.has("n1")).toBe(false);
  });

  test("remote listeners: not for intake, relation or other Fase 2 events", () => {
    const s = ready3();
    const seen: string[] = [];
    s.onRemoteChange((e) => seen.push(e.type));
    s.onEvent(itemEv(11, "intake.created" as "item.created", item("n1", { intake_state: "pending" })));
    s.onEvent(ev(12, "relation.created", rel("r1", "i1", "i2"), { entity_id: "r1", version: 1 }));
    s.onEvent(deleted(13, "i1", 2, "archived"));
    expect(seen).toEqual(["item.deleted"]);
  });

  test("the Fase 2 fixture converges: archived and intake ids off the board, relations follow the reason", () => {
    const s = new ProjectSync(fase2Snapshot.project.id, ME);
    s.setSnapshot(fase2Snapshot);
    for (const e of fase2Events) {
      s.onEvent(e);
      const items = s.getState().items;
      for (const id of offBoardAfter(e.seq)) expect(items.has(id), `${id} after seq ${e.seq}`).toBe(false);
    }
    const st = s.getState();
    expect(s.needsReload).toBe(false);
    expect(s.lastSeq).toBe(fase2Events.at(-1)!.seq);
    expect([...st.items.keys()].sort()).toEqual(["a", "b", "n1"]);
    expect(st.intake.size).toBe(0);
    expect([...st.relations.keys()]).toEqual(["r1"]); // r1 (a blocks archived c) stays; r2 was deleted
    expect(st.items.get("a")).toMatchObject({ version: 3, cycle_id: "c1" });
    expect(st.items.get("a")?.module_ids).toBeUndefined();
    expect(st.statuses.map((x) => x.id)).toEqual(["s-todo", "s-done", "s-rev"]);
    expect([...st.cycles.keys()]).toEqual(["c1"]);
    expect(st.cycles.get("c1")?.goal).toBe("Rilis");
    expect([...st.modules.keys()]).toEqual(["m2"]);
    expect([...st.views.keys()]).toEqual(["v2"]);
    expect(st.project?.auto_archive_days).toBe(30);
  });

  test("legacy ProjectSyncV2 replaying fase2Events: no throw, archived and intake ids never in items, restored and accepted items present, lastSeq equals the last seq", () => {
    const s = new ProjectSyncV2(fase2Snapshot.project.id, ME);
    s.setSnapshot(fase2Snapshot);
    for (const e of fase2Events) {
      expect(() => s.onEvent(e)).not.toThrow();
      const items = s.getState().items;
      for (const id of offBoardAfter(e.seq)) expect(items.has(id), `${id} after seq ${e.seq}`).toBe(false);
    }
    const items = s.getState().items;
    for (const id of [...fase2Ids.archived, ...fase2Ids.intake]) expect(items.has(id)).toBe(false);
    expect(items.has(fase2Ids.restored)).toBe(true);
    expect(items.has(fase2Ids.accepted)).toBe(true);
    expect(items.has(fase2Ids.deleted)).toBe(false);
    expect(s.needsReload).toBe(false);
    expect(s.lastSeq).toBe(fase2Events.at(-1)!.seq);
  });
});

describe("protocol 4: pages", () => {
  const page = (id: string, over: Partial<PageMeta> = {}) => fxPage(id, { project_id: P, ...over });
  const snap4 = (seq: number, pages: PageMeta[]): Snapshot => ({ ...snapshot(seq, [item("i1")]), protocol: 4, pages });
  function ready4(pages: PageMeta[] = [page("pg1")], seq = 10) {
    const s = new ProjectSync(P, ME);
    s.setSnapshot(snap4(seq, pages));
    return s;
  }
  const pageEv = (seq: number, type: "page.created" | "page.updated" | "page.restored", pg: PageMeta, fields?: string[], over: Partial<SyncEvent> = {}) =>
    ev(seq, type, fields ? { ...pg, fields } : pg, { entity_id: pg.id, version: pg.version, ...over });
  const pageGone = (seq: number, id: string, version: number, over: Partial<SyncEvent> = {}) =>
    ev(seq, "page.deleted", { id }, { entity_id: id, version, ...over });

  test("snapshot pages fill state.pages; protocol 3 snapshot → fase3 false, pages empty", () => {
    const s = ready4([page("pg1"), page("pg2", { parent_id: "pg1" })]);
    expect([...s.getState().pages.keys()]).toEqual(["pg1", "pg2"]);
    expect(s.getState().pages.get("pg2")).toEqual(page("pg2", { parent_id: "pg1" }));
    expect(s.getState().fase3).toBe(true);
    expect(s.getState().fase2).toBe(true);
    expect(new ProjectSync(P, ME).getState()).toMatchObject({ fase3: false, pages: new Map() });
    const old = new ProjectSync(P, ME);
    old.setSnapshot({ ...snapshot(10, [item("i1")]), protocol: 3 });
    expect(old.getState().fase3).toBe(false);
    expect(old.getState().pages.size).toBe(0);
    expect(old.getState().items.has("i1")).toBe(true);
  });

  test("page.created and page.updated store the metadata only: no fields key", () => {
    const s = ready4([]);
    s.onEvent(pageEv(11, "page.created", page("pg1", { title: "" })));
    s.onEvent(pageEv(12, "page.updated", page("pg1", { title: "Notulen", version: 2 }), ["title"]));
    expect(s.getState().pages.get("pg1")).toEqual(page("pg1", { title: "Notulen", version: 2 }));
  });

  test("page.updated with a lower or equal version is ignored", () => {
    const s = ready4([page("pg1", { title: "v3", version: 3 })]);
    s.onEvent(pageEv(11, "page.updated", page("pg1", { title: "v2", version: 2 }), ["title"]));
    s.onEvent(pageEv(12, "page.updated", page("pg1", { title: "v3 lain", version: 3 }), ["title"]));
    expect(s.getState().pages.get("pg1")?.title).toBe("v3");
    expect(s.lastSeq).toBe(12);
    // Saves without an event raise the version: the next event may skip some.
    s.onEvent(pageEv(13, "page.updated", page("pg1", { title: "v9", version: 9 }), ["title"]));
    expect(s.getState().pages.get("pg1")?.title).toBe("v9");
  });

  test("page.deleted then a stale page.updated does not resurrect the page; page.restored with a higher version brings it back", () => {
    const s = ready4([page("pg1", { version: 2 })]);
    s.onEvent(pageGone(11, "pg1", 4));
    expect(s.getState().pages.has("pg1")).toBe(false);
    s.onEvent(pageEv(12, "page.updated", page("pg1", { version: 3 }), ["title"]));
    s.onEvent(pageEv(13, "page.updated", page("pg1", { version: 4 }), ["title"]));
    s.confirm("late", { page: page("pg1", { version: 4 }) }); // a slow PATCH response
    expect(s.getState().pages.has("pg1")).toBe(false);
    s.onEvent(pageEv(14, "page.restored", page("pg1", { version: 5 })));
    expect(s.getState().pages.get("pg1")?.version).toBe(5);
    // A delete older than the page held is stale.
    s.onEvent(pageGone(15, "pg1", 5));
    expect(s.getState().pages.has("pg1")).toBe(true);
  });

  test("page events during the snapshot fetch are buffered, and only those after its seq apply", () => {
    const s = new ProjectSync(P, ME);
    s.onSubscribed(5);
    s.onEvent(pageEv(6, "page.updated", page("pg1", { title: "dari 6", version: 2 }), ["title"]));
    s.onEvent(pageGone(7, "pg2", 2));
    s.onEvent(pageEv(8, "page.created", page("pg3")));
    s.onEvent(pageGone(9, "pg1", 4));
    expect(s.getState().pages.size).toBe(0);
    s.setSnapshot(snap4(7, [page("pg1", { title: "dari snapshot", version: 3 })])); // holds 6 and 7
    expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
    expect(s.lastSeq).toBe(9);
    expect(s.needsReload).toBe(false);
  });

  test("a page event behind a gap is not applied; the reload brings it, and duplicates after it change nothing", () => {
    const s = ready4();
    s.onEvent(pageEv(13, "page.created", page("pg9")));
    expect(s.needsReload).toBe(true);
    expect(s.getState().pages.has("pg9")).toBe(false);
    s.beginResync();
    expect(s.getState().pages.has("pg1")).toBe(true); // the last good list stays visible
    s.setSnapshot(snap4(13, [page("pg1"), page("pg9")]));
    const pages = s.getState().pages;
    s.onEvent(pageEv(13, "page.created", page("pg9", { title: "ulang" })));
    s.onEvent(pageGone(12, "pg1", 2));
    expect(s.getState().pages).toBe(pages);
    expect(s.needsReload).toBe(false);
  });

  test("a reload tombstones the pages it no longer has and clears the tombstones of those it has", () => {
    const s = ready4([page("pg1", { version: 3 }), page("pg2", { version: 2 })]);
    s.onEvent(pageGone(11, "pg2", 8));
    s.beginResync();
    s.setSnapshot(snap4(30, [page("pg2", { version: 4 })])); // pg1 deleted meanwhile; pg2 back below its tombstone (DB restored)
    s.confirm("late", { page: page("pg1", { version: 3 }) });
    expect([...s.getState().pages.keys()]).toEqual(["pg2"]);
    s.onEvent(pageEv(31, "page.updated", page("pg2", { title: "v5", version: 5 }), ["title"]));
    expect(s.getState().pages.get("pg2")?.title).toBe("v5");
    s.onEvent(pageEv(32, "page.restored", page("pg1", { version: 5 })));
    expect(s.getState().pages.has("pg1")).toBe(true);
  });

  test("an own new page survives an older snapshot that lands after its create response", () => {
    const s = ready4();
    s.beginResync();
    s.confirm("m1", { page: page("pg2") }); // the response beats the snapshot, which was read before the create
    s.onEvent(pageEv(21, "page.created", page("pg2"), undefined, { client_mutation_id: "m1", actor_user_id: ME }));
    s.setSnapshot(snap4(20, [page("pg1")]));
    expect([...s.getState().pages.keys()]).toEqual(["pg1", "pg2"]);
    s.onEvent(pageEv(22, "page.updated", page("pg2", { title: "v2", version: 2 }), ["title"]));
    expect(s.getState().pages.get("pg2")?.title).toBe("v2");
    // Also when the event arrives live, after the snapshot.
    s.beginResync();
    s.confirm("m2", { page: page("pg3") });
    s.setSnapshot(snap4(22, [page("pg1"), page("pg2", { version: 2 })]));
    expect(s.getState().pages.has("pg3")).toBe(false);
    s.onEvent(pageEv(23, "page.created", page("pg3")));
    expect(s.getState().pages.has("pg3")).toBe(true);
  });

  test("a page deleted elsewhere during a reload stays gone whatever version a late own response or page.updated has; page.restored brings it back", () => {
    const s = ready4([page("pg1", { version: 3 })]);
    s.applyOptimistic("m1", patchPage("pg1", { title: "x" }));
    s.beginResync();
    s.setSnapshot(snap4(30, [])); // saves took it to v7, the own PATCH to v8, the delete to v9
    s.confirm("m1", { page: page("pg1", { title: "x", version: 8 }) });
    expect(s.getState().pages.size).toBe(0);
    s.onEvent(pageEv(31, "page.updated", page("pg1", { version: 8 }), ["title"]));
    expect(s.getState().pages.size).toBe(0);
    s.onEvent(pageEv(32, "page.restored", page("pg1", { version: 10 })));
    expect(s.getState().pages.get("pg1")?.version).toBe(10);
    // Back under the normal version rule.
    s.onEvent(pageEv(33, "page.updated", page("pg1", { title: "v11", version: 11 }), ["title"]));
    expect(s.getState().pages.get("pg1")?.title).toBe("v11");
  });

  test("page.deleted takes the sub-pages out at once, without a tombstone", () => {
    const s = ready4([page("pg1"), page("pg2", { parent_id: "pg1", version: 4 }), page("pg3")]);
    s.onEvent(pageGone(11, "pg1", 1)); // stale: nothing goes
    expect(s.getState().pages.size).toBe(3);
    s.onEvent(pageGone(12, "pg1", 2));
    expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
    s.confirm("m1", { page: page("pg2", { version: 4 }) }); // no tombstone until its own event
    expect(s.getState().pages.has("pg2")).toBe(true);
    s.onEvent(pageGone(13, "pg2", 5));
    s.confirm("m2", { page: page("pg2", { version: 5 }) });
    expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
  });

  test("state.pages keeps its identity until a page changes: other events, stale ones, other patches and reloads reuse the Map", () => {
    const s = ready4([page("pg1"), page("pg2")]);
    const before = s.getState().pages;
    s.onEvent(itemEv(11, "item.updated", item("i1", { version: 2 })));
    s.onEvent(pageEv(12, "page.updated", page("pg1"), ["title"])); // stale
    s.applyOptimistic("m1", patchItem("i1", { title: "x" }));
    s.beginResync();
    s.setSnapshot(snap4(20, [page("pg1"), page("pg2")])); // equal content, new objects
    expect(s.getState().pages).toBe(before);

    s.onEvent(pageEv(21, "page.updated", page("pg2", { title: "baru", version: 2 }), ["title"]));
    const after = s.getState().pages;
    expect(after).not.toBe(before);
    expect(after.get("pg1")).toBe(before.get("pg1")); // untouched entries keep theirs
    expect(before.get("pg2")?.title).toBe("Halaman pg2"); // a published Map never changes
    s.onEvent(pageGone(22, "pg1", 2));
    expect([...after.keys()]).toEqual(["pg1", "pg2"]);
    expect([...s.getState().pages.keys()]).toEqual(["pg2"]);
  });

  test("patchPage is confirmed by the response or the echo, rolled back on failure, and keeps one Map while pending", () => {
    const s = ready4([page("pg1")]);
    s.applyOptimistic("m1", patchPage("pg1", { title: "Judul saya" }));
    const pending = s.getState().pages;
    expect(pending.get("pg1")?.title).toBe("Judul saya");
    s.onEvent(itemEv(11, "item.updated", item("i1", { version: 2 })));
    expect(s.getState().pages).toBe(pending);
    s.confirm("m1", { page: page("pg1", { title: "Judul saya", version: 2 }) });
    expect(s.pendingCount).toBe(0);
    s.onEvent(pageEv(12, "page.updated", page("pg1", { title: "Judul saya", version: 2 }), ["title"], { client_mutation_id: "m1", actor_user_id: ME }));
    expect(s.getState().pages.get("pg1")).toEqual(page("pg1", { title: "Judul saya", version: 2 }));

    s.applyOptimistic("m2", patchPage("pg1", { title: "gagal" }));
    s.rollback("m2");
    expect(s.getState().pages.get("pg1")?.title).toBe("Judul saya");
    s.applyOptimistic("m3", patchPage("tidak-ada", { title: "x" }));
    expect(s.getState().pages.has("tidak-ada")).toBe(false);
  });

  test("confirm removedPage (a delete's 204) takes the page and its sub-pages out for good, echo or not", () => {
    vi.useFakeTimers();
    try {
      const s = ready4([page("pg1", { version: 3 }), page("pg2", { parent_id: "pg1" }), page("pg3")]);
      s.applyOptimistic("m1", removePage("pg1"));
      s.confirm("m1", { removedPage: { id: "pg1", version: s.pageVersion("pg1") } });
      vi.advanceTimersByTime(60_000); // no echo: the socket is down
      expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
      expect(s.pendingCount).toBe(0);
      s.confirm("late", { page: page("pg1", { version: 4 }) }); // an answer from before the delete
      expect(s.getState().pages.has("pg1")).toBe(false);
      // Its echoes change nothing; the restore (Urungkan) brings it back by its answer alone.
      s.onEvent(pageGone(11, "pg1", 4, { client_mutation_id: "m1" }));
      s.onEvent(pageGone(12, "pg2", 2, { client_mutation_id: "m1" }));
      expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
      s.confirm("m2", { page: page("pg1", { version: 5 }) });
      expect(s.getState().pages.get("pg1")?.version).toBe(5);
      s.confirm("m3", { removedPage: { id: "unknown", version: 0 } });
      expect(s.getState().pages.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("confirm removedPage leaves no tombstone on sub-pages: one moved out just before the delete shows with its event", () => {
    const s = ready4([page("pg1"), page("pg2", { parent_id: "pg1" })]);
    s.applyOptimistic("m1", removePage("pg1"));
    s.confirm("m1", { removedPage: { id: "pg1", version: s.pageVersion("pg1") } });
    expect(s.getState().pages.size).toBe(0);
    s.onEvent(pageEv(11, "page.updated", page("pg2", { version: 2 }), ["parent"])); // the move, before the delete's echo
    s.onEvent(pageGone(12, "pg1", 2, { client_mutation_id: "m1" }));
    expect([...s.getState().pages.keys()]).toEqual(["pg2"]);
  });

  test("a late removedPage does not take out a page that was restored meanwhile", () => {
    const s = ready4([page("pg1", { version: 3 }), page("pg2", { parent_id: "pg1" })]);
    s.applyOptimistic("m1", removePage("pg1"));
    const version = s.pageVersion("pg1"); // the hidden page is still held
    expect(version).toBe(3);
    s.onEvent(pageGone(11, "pg1", 4, { client_mutation_id: "m1" }));
    s.onEvent(pageEv(12, "page.restored", page("pg1", { version: 5 })));
    s.onEvent(pageEv(13, "page.restored", page("pg2", { parent_id: "pg1", version: 3 })));
    s.confirm("m1", { removedPage: { id: "pg1", version } });
    expect([...s.getState().pages.keys()]).toEqual(["pg1", "pg2"]);
    s.onEvent(pageEv(14, "page.updated", page("pg1", { title: "Baru", version: 6 }), ["title"]));
    expect(s.getState().pages.get("pg1")?.title).toBe("Baru");
  });

  test("removedPage while a newer save of the page came in: it stays hidden until the echo", () => {
    const s = ready4([page("pg1", { version: 3 })]);
    s.applyOptimistic("m1", removePage("pg1"));
    const version = s.pageVersion("pg1");
    s.onEvent(pageEv(11, "page.updated", page("pg1", { version: 4 }), ["content"]));
    s.confirm("m1", { removedPage: { id: "pg1", version } });
    expect(s.getState().pages.size).toBe(0);
    s.onEvent(pageGone(12, "pg1", 5, { client_mutation_id: "m1" }));
    expect(s.getState().pages.size).toBe(0);
    expect(s.pendingCount).toBe(0);
  });

  test("removePage hides a page with its sub-pages until the echoes land", () => {
    const s = ready4([page("pg1"), page("pg2", { parent_id: "pg1" }), page("pg3")]);
    s.applyOptimistic("m1", removePage("pg1"));
    expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
    s.rollback("m1");
    expect(s.getState().pages.size).toBe(3);
    s.applyOptimistic("m2", removePage("pg1"));
    s.confirm("m2");
    s.onEvent(pageGone(11, "pg1", 2, { client_mutation_id: "m2", actor_user_id: ME }));
    s.onEvent(pageGone(12, "pg2", 2, { client_mutation_id: "m2", actor_user_id: ME }));
    expect([...s.getState().pages.keys()]).toEqual(["pg3"]);
  });

  test("a resume on a server with another protocol reloads: page support appears or goes without a manual refresh", () => {
    const s = ready4();
    s.onSubscribed(10, 4);
    s.onSubscribed(10); // an api that sends no protocol
    expect(s.needsReload).toBe(false);
    s.onSubscribed(10, 3); // rolled back to Fase 2
    expect(s.needsReload).toBe(true);
    s.beginResync();
    s.onSubscribed(10, 3);
    s.setSnapshot({ ...snapshot(10, [item("i1")]), protocol: 3 });
    expect(s.getState()).toMatchObject({ fase3: false, pages: new Map(), status: "ready" });
    expect(s.needsReload).toBe(false);
    s.onSubscribed(10, 4); // deployed again
    expect(s.needsReload).toBe(true);
    s.beginResync();
    s.onSubscribed(10, 4);
    s.setSnapshot(snap4(10, [page("pg1")]));
    expect(s.getState().fase3).toBe(true);
    expect(s.getState().pages.has("pg1")).toBe(true);
    expect(s.needsReload).toBe(false);
  });

  test("remote listeners hear page events from others, once each, and not stale ones or their own", () => {
    const s = ready4();
    const seen: number[] = [];
    s.onRemoteChange((e) => seen.push(e.seq));
    s.onEvent(pageEv(11, "page.created", page("pg2")));
    s.onEvent(pageEv(11, "page.created", page("pg2")));
    s.onEvent(pageEv(12, "page.updated", page("pg2"), ["title"]));
    s.onEvent(pageEv(13, "page.updated", page("pg2", { version: 2 }), ["title"], { actor_user_id: ME }));
    s.onEvent(pageGone(14, "pg2", 3));
    expect(seen).toEqual([11, 14]);
  });

  test("the Fase 3 fixture converges", () => {
    const s = new ProjectSync(fase3Snapshot.project.id, ME);
    s.setSnapshot(fase3Snapshot);
    for (const e of fase3Events) s.onEvent(e);
    const st = s.getState();
    expect(s.needsReload).toBe(false);
    expect(s.lastSeq).toBe(fase3Events.at(-1)!.seq);
    expect([...st.pages.keys()].sort()).toEqual(["pg1", "pg2", "pg4"]);
    expect(st.pages.get("pg1")).toMatchObject({ version: 9, content_rev: 6, has_content: true });
    expect(st.pages.get("pg2")?.parent_id).toBe("pg1");
    expect(st.pages.get("pg4")).toMatchObject({ title: "Notulen", version: 2 });
    expect([...st.items.keys()].sort()).toEqual(["a", "e"]);
  });

  test("legacy ProjectSyncV3 replaying fase3Events: no throw, page.* ignored, lastSeq equals the last seq", () => {
    const s = new ProjectSyncV3(fase3Snapshot.project.id, ME);
    const remote: string[] = [];
    s.onRemoteChange((e) => remote.push(e.type));
    s.setSnapshot(fase3Snapshot);
    for (const e of fase3Events) expect(() => s.onEvent(e)).not.toThrow();
    const st = s.getState();
    expect(st).not.toHaveProperty("pages");
    expect(st.fase2).toBe(true);
    expect(remote.filter((t) => t.startsWith("page."))).toEqual([]);
    expect([...st.items.keys()].sort()).toEqual(["a", "e"]);
    expect(st.items.get("a")).toMatchObject({ version: 3, title: "Task 1 akhir" });
    expect(s.needsReload).toBe(false);
    expect(s.lastSeq).toBe(fase3Events.at(-1)!.seq);
  });
});
