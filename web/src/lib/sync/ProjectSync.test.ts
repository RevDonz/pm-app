import { describe, expect, test, vi } from "vitest";
import type { Activity, Comment, Item, Snapshot } from "@/lib/types";
import { ProjectSync, patchItem, type SyncEvent } from "./ProjectSync";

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
    description: null,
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

  test("getState is referentially stable between changes", () => {
    const s = ready();
    expect(s.getState()).toBe(s.getState());
  });
});
