import { describe, expect, test } from "vitest";
import type { Notification } from "@/lib/types";
import { groupByTarget, mergeLive, notificationHref, notificationText } from "./inbox";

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

/** A page notification as the api sends it (TestPageNotificationListed). */
function pageNote(over: Partial<Notification> = {}): Notification {
  return n({ target: "page", item_id: "", item_key: "", item_title: "", page_id: "pg1", page_title: "Rapat <Mingguan>", kind: "page_mentioned", actor_label: "Admin", ...over });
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
    ["page_mentioned", { kind: "page_mentioned" }, "Andi menyebut Anda"],
    ["page_mentioned by several editors at once", { kind: "page_mentioned", actor_label: null }, "Seseorang menyebut Anda"],
    ["unknown kind", { kind: "something_new" }, "Andi memperbarui"],
  ];
  test.each(table)("%s", (_name, over, want) => {
    expect(notificationText(n(over))).toBe(want);
  });
});

describe("groupByTarget", () => {
  test("a general page (no project key) leads to /pages", () => {
    expect(groupByTarget([pageNote({ project_key: "" })])[0].href).toBe("/pages/pg1");
  });

  test("groups by project + item key, newest group first, newest row first inside", () => {
    const list = [
      n({ id: "a", item_key: "BIL-1", created_at: "2026-12-10T12:00:00Z" }),
      n({ id: "b", item_key: "BIL-2", item_title: "Lain", created_at: "2026-12-10T11:00:00Z" }),
      n({ id: "c", item_key: "BIL-1", created_at: "2026-12-10T10:00:00Z" }),
      n({ id: "d", item_key: "BIL-1", project_key: "OPS", created_at: "2026-12-10T09:00:00Z" }),
    ];
    const groups = groupByTarget(list); // without target: a Fase 2 api
    expect(groups.map((g) => [g.id, g.target, g.href, g.itemKey, g.rows.map((r) => r.id)])).toEqual([
      ["item:BIL/BIL-1", "item", "/p/BIL?item=BIL-1", "BIL-1", ["a", "c"]],
      ["item:BIL/BIL-2", "item", "/p/BIL?item=BIL-2", "BIL-2", ["b"]],
      ["item:OPS/BIL-1", "item", "/p/OPS?item=BIL-1", "BIL-1", ["d"]],
    ]);
    expect(groups[0].title).toBe("Judul");
  });
  test("groupByTarget groups page notifications per page and links to /p/KEY/pages/<id>", () => {
    const groups = groupByTarget([
      pageNote({ id: "a", page_title: "Judul baru" }),
      n({ id: "b", target: "item", page_id: "", page_title: "" }),
      pageNote({ id: "c" }),
      pageNote({ id: "d", page_id: "pg2", page_title: "  ", project_key: "OPS" }),
    ]);
    expect(groups.map((g) => [g.id, g.target, g.href, g.title, g.rows.map((r) => r.id)])).toEqual([
      ["page:pg1", "page", "/p/BIL/pages/pg1", "Judul baru", ["a", "c"]], // the newest row's title
      ["item:BIL/BIL-1", "item", "/p/BIL?item=BIL-1", "Judul", ["b"]],
      ["page:pg2", "page", "/p/OPS/pages/pg2", "Tanpa judul", ["d"]],
    ]);
  });
  test("empty list gives no groups", () => {
    expect(groupByTarget([])).toEqual([]);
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
