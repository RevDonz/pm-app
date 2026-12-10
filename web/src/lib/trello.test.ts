import { describe, expect, test } from "vitest";
import { buildImportBody, defaultListMap, defaultMemberMap, parseTrelloExport, summarizeImport, type ParsedTrello } from "./trello";
import type { Member, Status } from "./types";

const statuses: Status[] = [
  { id: "s-backlog", name: "Backlog", category: "backlog", position: 1, color: "#000" },
  { id: "s-todo", name: "To Do", category: "unstarted", position: 2, color: "#000" },
  { id: "s-doing", name: "In Progress", category: "started", position: 3, color: "#000" },
  { id: "s-done", name: "Done", category: "done", position: 4, color: "#000" },
];

const board = {
  name: "Proyek Lama",
  lists: [
    { id: "l2", name: "Doing", closed: false, pos: 20 },
    { id: "l1", name: "Todo", closed: false, pos: 10 },
    { id: "lx", name: "Lama", closed: true, pos: 5 },
  ],
  cards: [
    { id: "c1", idList: "l1", closed: false },
    { id: "c2", idList: "l1", closed: true },
    { id: "c3", idList: "l2", closed: false },
    { id: "c4", idList: "lx", closed: false },
  ],
  members: [{ id: "m1", fullName: "Ani Wijaya", username: "ani" }],
  labels: [{ id: "lb1", name: "Bug", color: "red" }],
};

function parsed(): ParsedTrello {
  const p = parseTrelloExport(board);
  if ("error" in p) throw new Error("unexpected");
  return p;
}

describe("parseTrelloExport", () => {
  test("rejects non-Trello JSON", () => {
    expect(parseTrelloExport(null)).toEqual({ error: "not_trello" });
    expect(parseTrelloExport([1, 2])).toEqual({ error: "not_trello" });
    expect(parseTrelloExport({ lists: [] })).toEqual({ error: "not_trello" });
    expect(parseTrelloExport({ lists: {}, cards: [] })).toEqual({ error: "not_trello" });
    expect(parseTrelloExport({ lists: [], cards: "x" })).toEqual({ error: "not_trello" });
  });

  test("offers open lists only, sorted by pos, with card counts", () => {
    const p = parsed();
    expect(p.lists.map((l) => [l.id, l.name, l.cardCount])).toEqual([
      ["l1", "Todo", 1],
      ["l2", "Doing", 1],
    ]);
    expect(p.cardCount).toBe(4);
    expect(p.archivedCount).toBe(1);
    expect(p.name).toBe("Proyek Lama");
    expect(p.members).toEqual(board.members);
    expect(p.labels).toEqual(board.labels);
  });

  test("tolerates missing members and labels", () => {
    const p = parseTrelloExport({ lists: [], cards: [] });
    expect(p).toMatchObject({ lists: [], members: [], labels: [], cardCount: 0, archivedCount: 0 });
  });
});

describe("defaultListMap", () => {
  test("matches by status name, case-insensitive and trimmed", () => {
    const lists = [
      { id: "a", name: "  in progress ", cardCount: 1, archivedCount: 0 },
      { id: "b", name: "DONE", cardCount: 1, archivedCount: 0 },
    ];
    expect(defaultListMap(lists, statuses)).toEqual({ a: "s-doing", b: "s-done" });
  });

  test("falls back to the first unstarted status", () => {
    const lists = [{ id: "a", name: "Ide liar", cardCount: 1, archivedCount: 0 }];
    expect(defaultListMap(lists, statuses)).toEqual({ a: "s-todo" });
  });
});

describe("defaultMemberMap", () => {
  const users: Member[] = [
    { id: "u1", name: "ani wijaya", handle: "x", avatar_color: "", role: "member" },
    { id: "u2", name: "Lain", handle: "Budi", avatar_color: "", role: "member" },
  ];
  test("matches fullName to name, then username to handle, else null", () => {
    const members = [
      { id: "m1", fullName: " Ani Wijaya ", username: "zzz" },
      { id: "m2", fullName: "Budi Santoso", username: "@budi" },
      { id: "m3", fullName: "Tidak Ada", username: "nobody" },
    ];
    expect(defaultMemberMap(members, users)).toEqual({ m1: "u1", m2: "u2", m3: null });
  });
});

describe("summarizeImport", () => {
  test("counts what is imported and skipped", () => {
    const p = parsed();
    expect(summarizeImport(p, { l1: "s-todo" }, false)).toEqual({ toImport: 1, skipped: 3 });
    expect(summarizeImport(p, { l1: "s-todo", l2: "s-doing" }, true)).toEqual({ toImport: 3, skipped: 1 });
  });
});

describe("buildImportBody", () => {
  test("omits skipped lists and keeps null members", () => {
    const body = buildImportBody({
      board,
      listMap: { l1: "s-todo", l2: "" },
      memberMap: { m1: null },
      labelMode: "skip",
      includeArchived: true,
    });
    expect(body).toEqual({
      board,
      list_map: { l1: "s-todo" },
      member_map: { m1: null },
      label_mode: "skip",
      include_archived: true,
    });
    expect("l2" in body.list_map).toBe(false);
  });
});
