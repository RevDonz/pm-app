import { describe, expect, test } from "vitest";
import type { Item, Relation, StatusCategory } from "./types";
import { ALL_CANCELLED, cardMeta, childrenOf, isBlocked, parseParentKey, subtaskChipText, subtaskProgress } from "./subtasks";

function item(id: string, over: Partial<Item> = {}): Item {
  return {
    id, project_id: "p1", number: 1, key: `BIL-${id}`, type: "task", title: id, status_id: "s-todo", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

const CATS: Record<string, StatusCategory> = { "s-todo": "unstarted", "s-doing": "started", "s-done": "done", "s-cancel": "cancelled", "s-wait": "awaiting_confirmation" };
const categoryOf = (id: string) => CATS[id];

function rel(id: string, from: string, to: string, kind: Relation["kind"] = "blocks"): Relation {
  return { id, project_id: "p1", kind, from_item_id: from, to_item_id: to, created_at: "2026-12-10T00:00:00Z" };
}

describe("subtaskProgress", () => {
  test("subtaskProgress: 2 of 5 done → '2/5 selesai'; cancelled children leave the denominator; all cancelled → 'Semua dibatalkan'; archived children are not counted", () => {
    const five = [
      item("a", { status_id: "s-done" }),
      item("b", { status_id: "s-done" }),
      item("c", { status_id: "s-todo" }),
      item("d", { status_id: "s-doing" }),
      item("e", { status_id: "s-wait" }),
    ];
    expect(subtaskProgress(five, categoryOf)).toEqual({ done: 2, total: 5, label: "2/5 selesai" });

    // Two cancelled children leave the denominator (and are never "done").
    const withCancelled = [...five, item("f", { status_id: "s-cancel" }), item("g", { status_id: "s-cancel" })];
    expect(subtaskProgress(withCancelled, categoryOf)).toEqual({ done: 2, total: 5, label: "2/5 selesai" });

    const allCancelled = [item("x", { status_id: "s-cancel" }), item("y", { status_id: "s-cancel" })];
    expect(subtaskProgress(allCancelled, categoryOf)).toEqual({ done: 0, total: 0, label: ALL_CANCELLED });
    expect(ALL_CANCELLED).toBe("Semua dibatalkan");

    // Archived children count neither above nor below the line.
    const withArchived = [...five, item("h", { status_id: "s-done", archived_at: "2026-12-11T00:00:00Z" })];
    expect(subtaskProgress(withArchived, categoryOf)).toEqual({ done: 2, total: 5, label: "2/5 selesai" });

    // A status the client does not know (yet) is not done, but counts.
    expect(subtaskProgress([item("z", { status_id: "s-new" })], categoryOf)).toEqual({ done: 0, total: 1, label: "0/1 selesai" });
    expect(subtaskProgress([], categoryOf)).toEqual({ done: 0, total: 0, label: "" });
  });

  test("the chip text is the short form: '2/5', or 'Dibatalkan' when every child is cancelled", () => {
    expect(subtaskChipText({ done: 2, total: 5, label: "2/5 selesai" })).toBe("2/5");
    expect(subtaskChipText({ done: 0, total: 0, label: ALL_CANCELLED })).toBe("Dibatalkan");
  });
});

describe("isBlocked", () => {
  test("Diblokir only while a blocks relation comes from a task not in Done/Dibatalkan", () => {
    const items = new Map([
      ["a", item("a", { status_id: "s-doing" })],
      ["b", item("b")],
      ["c", item("c", { status_id: "s-done" })],
      ["d", item("d", { status_id: "s-cancel" })],
      ["w", item("w", { status_id: "s-wait" })],
    ]);
    const rels = (...r: Relation[]) => new Map(r.map((x) => [x.id, x]));
    expect(isBlocked("b", rels(rel("r1", "a", "b")), items, categoryOf)).toBe(true);
    // Direction matters: a blocks b, so a is not blocked.
    expect(isBlocked("a", rels(rel("r1", "a", "b")), items, categoryOf)).toBe(false);
    // A done or cancelled blocker blocks nothing.
    expect(isBlocked("b", rels(rel("r1", "c", "b"), rel("r2", "d", "b")), items, categoryOf)).toBe(false);
    // Awaiting confirmation is not finished yet.
    expect(isBlocked("b", rels(rel("r1", "w", "b")), items, categoryOf)).toBe(true);
    // Other kinds never block.
    expect(isBlocked("b", rels(rel("r1", "a", "b", "relates_to"), rel("r2", "a", "b", "duplicate_of")), items, categoryOf)).toBe(false);
    // A blocker off the board (archived, ruling F10) never counts.
    expect(isBlocked("b", rels(rel("r1", "gone", "b")), items, categoryOf)).toBe(false);
    // Nor one that slipped into the map archived, or an intake request not accepted yet.
    const odd = new Map(items)
      .set("arch", item("arch", { status_id: "s-doing", archived_at: "2026-12-11T00:00:00Z" }))
      .set("req", item("req", { status_id: "s-todo", intake_state: "pending" }))
      .set("acc", item("acc", { status_id: "s-todo", intake_state: "accepted" }));
    expect(isBlocked("b", rels(rel("r1", "arch", "b"), rel("r2", "req", "b")), odd, categoryOf)).toBe(false);
    expect(isBlocked("b", rels(rel("r3", "acc", "b")), odd, categoryOf)).toBe(true);
  });
});

describe("children and card meta", () => {
  test("childrenOf: the board children of a task, in creation order", () => {
    const items = new Map([
      ["p", item("p")],
      ["c2", item("c2", { parent_id: "p", number: 7 })],
      ["c1", item("c1", { parent_id: "p", number: 3 })],
      ["x", item("x", { parent_id: "other", number: 1 })],
    ]);
    expect(childrenOf(items, "p").map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  test("cardMeta: blocked, sub-task progress and the parent key, reusing unchanged entries", () => {
    const items = new Map([
      ["p", item("p", { key: "BIL-1" })],
      ["c1", item("c1", { parent_id: "p", status_id: "s-done" })],
      ["c2", item("c2", { parent_id: "p" })],
      ["q", item("q", { key: "BIL-9", status_id: "s-doing" })],
      ["lonely", item("lonely")],
    ]);
    const relations = new Map([["r", rel("r", "q", "p")]]);
    const m = cardMeta(items, relations, categoryOf);
    expect(m.get("p")).toEqual({ blocked: true, progress: { done: 1, total: 2, label: "1/2 selesai" }, parentKey: null });
    expect(m.get("c1")).toEqual({ blocked: false, progress: null, parentKey: "BIL-1" });
    expect(m.has("lonely")).toBe(false);
    expect(m.has("q")).toBe(false);

    // Recomputed with nothing changed for p: the very same object (memoised cards stay put).
    const again = cardMeta(new Map(items).set("lonely", item("lonely", { title: "new" })), relations, categoryOf, m);
    expect(again.get("p")).toBe(m.get("p"));
    expect(again.get("c1")).toBe(m.get("c1"));
    // Every entry the same: the very same map, so memoised columns (Board's Column) do not re-render (M9).
    expect(again).toBe(m);
    // One entry changes: a new map, the unchanged entries still reused.
    const done = cardMeta(new Map(items).set("c2", item("c2", { parent_id: "p", status_id: "s-done" })), relations, categoryOf, m);
    expect(done).not.toBe(m);
    expect(done.get("p")?.progress?.done).toBe(2);
    expect(done.get("c1")).toBe(m.get("c1"));
    // An entry gone: a new map too.
    expect(cardMeta(new Map(items).set("c1", item("c1", { status_id: "s-done" })), relations, categoryOf, m).has("c1")).toBe(false);
  });

  test("parseParentKey: a full key or a bare number in this project", () => {
    expect(parseParentKey("bil-140", "BIL")).toBe("BIL-140");
    expect(parseParentKey(" 140 ", "BIL")).toBe("BIL-140");
    expect(parseParentKey("#140", "BIL")).toBe("BIL-140");
    expect(parseParentKey("", "BIL")).toBeNull();
    expect(parseParentKey("abc", "BIL")).toBeNull();
  });
});
