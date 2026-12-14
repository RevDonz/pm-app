import { describe, expect, test } from "vitest";
import type { Notification } from "@/lib/types";
import { groupByItem, mergeLive, notificationHref, notificationText } from "./inbox";

function n(over: Partial<Notification> = {}): Notification {
  return {
    id: "n1",
    item_id: "i1",
    item_key: "BIL-1",
    item_title: "Judul",
    project_key: "BIL",
    kind: "commented",
    actor_label: "Andi",
    data: null,
    created_at: "2026-12-10T10:00:00Z",
    read_at: null,
    excerpt: null,
    ...over,
  };
}

describe("notificationText", () => {
  const table: Array<[string, Partial<Notification>, string]> = [
    ["assigned", { kind: "assigned" }, "Andi menugaskan Anda"],
    ["mentioned", { kind: "mentioned" }, "Andi menyebut Anda"],
    ["commented", { kind: "commented" }, "Andi mengomentari"],
    ["requester_replied", { kind: "requester_replied", actor_label: "Budi" }, "Pemohon membalas"],
    ["status_changed with target", { kind: "status_changed", data: { from: "To Do", to: "Done" } }, "Andi memindahkan ke Done"],
    ["status_changed without data", { kind: "status_changed", data: null }, "Andi mengubah status"],
    ["status_changed with junk data", { kind: "status_changed", data: "x" }, "Andi mengubah status"],
    ["no actor", { kind: "mentioned", actor_label: null }, "Seseorang menyebut Anda"],
    ["unknown kind", { kind: "something_new" }, "Andi memperbarui"],
  ];
  test.each(table)("%s", (_name, over, want) => {
    expect(notificationText(n(over))).toBe(want);
  });
});

describe("groupByItem", () => {
  test("groups by project + item key, newest group first, newest row first inside", () => {
    const list = [
      n({ id: "a", item_key: "BIL-1", created_at: "2026-12-10T12:00:00Z" }),
      n({ id: "b", item_key: "BIL-2", item_title: "Lain", created_at: "2026-12-10T11:00:00Z" }),
      n({ id: "c", item_key: "BIL-1", created_at: "2026-12-10T10:00:00Z" }),
      n({ id: "d", item_key: "BIL-1", project_key: "OPS", created_at: "2026-12-10T09:00:00Z" }),
    ];
    const groups = groupByItem(list);
    expect(groups.map((g) => [g.projectKey, g.itemKey, g.rows.map((r) => r.id)])).toEqual([
      ["BIL", "BIL-1", ["a", "c"]],
      ["BIL", "BIL-2", ["b"]],
      ["OPS", "BIL-1", ["d"]],
    ]);
    expect(groups[0].title).toBe("Judul");
  });
  test("empty list gives no groups", () => {
    expect(groupByItem([])).toEqual([]);
  });
});

describe("mergeLive", () => {
  test("prepends live rows that are not in the list yet, newest first, without duplicates", () => {
    const list = [n({ id: "a" }), n({ id: "b" })];
    const live = [n({ id: "c" }), n({ id: "a" })];
    expect(mergeLive(list, live).map((x) => x.id)).toEqual(["c", "a", "b"]);
  });
  test("keeps the list as is when nothing is new", () => {
    const list = [n({ id: "a" })];
    expect(mergeLive(list, [n({ id: "a" })])).toBe(list);
  });
});

describe("notificationHref", () => {
  test("a notification about a comment points into the comments", () => {
    for (const kind of ["commented", "mentioned", "requester_replied"] as const) {
      expect(notificationHref(n({ kind, data: { comment_id: "c1" } }))).toBe("/p/BIL?item=BIL-1#komentar");
    }
  });
  test("any other notification points at the task", () => {
    for (const data of [null, "x", {}, { to: "Done" }]) {
      expect(notificationHref(n({ kind: "status_changed", data }))).toBe("/p/BIL?item=BIL-1");
    }
  });
});
