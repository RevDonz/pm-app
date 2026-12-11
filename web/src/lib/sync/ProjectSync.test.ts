import { describe, expect, test, vi } from "vitest";
import type { Activity, Comment, Item, Snapshot } from "@/lib/types";
import { ProjectSync, addComment, patchItem, removeComment, type SyncEvent } from "./ProjectSync";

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
    requester: null,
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

  test("after a reload, a stale confirm does not resurrect an item deleted elsewhere", () => {
    const s = ready([item("i1", { version: 2 }), item("i2")]);
    s.applyOptimistic("m1", patchItem("i1", { title: "b" }));
    s.beginResync();
    s.setSnapshot(snapshot(20, [item("i2")])); // i1 was deleted meanwhile
    s.confirm("m1", { item: item("i1", { title: "b", version: 2 }) });
    expect(s.getState().items.has("i1")).toBe(false);
    expect(s.pendingCount).toBe(0);
    // A response that is newer than anything the snapshot knew is still taken.
    s.confirm("m2", { item: item("i1", { title: "c", version: 3 }) });
    expect(s.getState().items.get("i1")?.version).toBe(3);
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
