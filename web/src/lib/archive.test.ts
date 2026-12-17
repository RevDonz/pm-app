import { afterEach, expect, test, vi } from "vitest";
import {
  ARCHIVE_NOT_CLOSED,
  ARCHIVE_OPEN_SUBTASKS,
  archiveBlockReason,
  archiveColumnResultText,
  archivedOn,
  archivePageMessage,
  fetchArchivedPage,
} from "./archive";
import type { Item, StatusCategory } from "./types";

function item(over: Partial<Item> = {}): Item {
  return {
    id: "i1", project_id: "p1", number: 1, key: "TK-1", type: "task", title: "Satu", status_id: "done", priority: "none", sort_key: "a0",
    due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1, has_description: false,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const CATS: Record<string, StatusCategory> = { done: "done", cancelled: "cancelled", todo: "unstarted", wait: "awaiting_confirmation", rev: "review" };
const categoryOf = (id: string) => CATS[id];

afterEach(() => vi.unstubAllGlobals());

test("archiveBlockReason: open category, open sub-task, eligible", () => {
  // Open categories (and awaiting confirmation) cannot be archived.
  for (const c of ["backlog", "unstarted", "started", "review", "awaiting_confirmation"] as const) {
    expect(archiveBlockReason(item({ status_id: "todo" }), c, [], categoryOf)).toBe(ARCHIVE_NOT_CLOSED);
  }
  expect(archiveBlockReason(item(), undefined, [], categoryOf)).toBe(ARCHIVE_NOT_CLOSED);
  expect(ARCHIVE_NOT_CLOSED).toBe("Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan.");

  // A sub-task that is not closed (awaiting the requester counts as open, F23) holds the parent.
  const parent = item();
  for (const s of ["todo", "wait", "rev"]) {
    expect(archiveBlockReason(parent, "done", [item({ id: "c1", parent_id: "i1", status_id: s })], categoryOf)).toBe(ARCHIVE_OPEN_SUBTASKS);
  }
  expect(ARCHIVE_OPEN_SUBTASKS).toBe("Sub-task belum selesai.");

  // Eligible: done or cancelled, every sub-task closed (an unrelated item is ignored).
  expect(archiveBlockReason(parent, "done", [], categoryOf)).toBeNull();
  expect(archiveBlockReason(item({ status_id: "cancelled" }), "cancelled", [], categoryOf)).toBeNull();
  const closedKids = [item({ id: "c1", parent_id: "i1", status_id: "done" }), item({ id: "c2", parent_id: "i1", status_id: "cancelled" })];
  expect(archiveBlockReason(parent, "done", closedKids, categoryOf)).toBeNull();
  expect(archiveBlockReason(parent, "done", [item({ id: "x", parent_id: "other", status_id: "todo" })], categoryOf)).toBeNull();

  // An intake request is never archived (B1): a reason too, though the menu shows no entry for it.
  expect(archiveBlockReason(item({ intake_state: "pending" }), "done", [], categoryOf)).not.toBeNull();
  expect(archiveBlockReason(item({ intake_state: "accepted" }), "done", [], categoryOf)).toBeNull();
});

test("archive page empty and no-match copy", () => {
  expect(archivePageMessage("", 0)).toBe("Belum ada task yang diarsipkan.");
  expect(archivePageMessage("   ", 0)).toBe("Belum ada task yang diarsipkan.");
  expect(archivePageMessage("laporan", 0)).toBe('Tidak ada task arsip yang cocok dengan "laporan".');
  expect(archivePageMessage(" laporan ", 0)).toBe('Tidak ada task arsip yang cocok dengan "laporan".');
  expect(archivePageMessage("laporan", 3)).toBeNull();
  expect(archivePageMessage("", 1)).toBeNull();
});

test("column result: the skipped count only when some were skipped", () => {
  expect(archiveColumnResultText({ archived: 45, skipped: 3 })).toBe("45 diarsipkan. 3 dilewati karena sub-task belum selesai.");
  expect(archiveColumnResultText({ archived: 4, skipped: 0 })).toBe("4 diarsipkan.");
});

test("archivedOn: the WIB calendar day of the archive instant", () => {
  expect(archivedOn("2026-12-02T18:30:00Z")).toBe("2026-12-03"); // 01:30 WIB the next day
  expect(archivedOn("2026-12-03T00:30:00+07:00")).toBe("2026-12-03"); // an old "+07:00" row: the same instant rule
  expect(archivedOn(null)).toBeNull();
});

test("fetchArchivedPage: q is trimmed, empty q and cursor are left out", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  await fetchArchivedPage("p1", "", null);
  await fetchArchivedPage("p1", "  lap an ", "2026-12-11T00:00:00Z,abc");
  expect(calls[0]).toBe("/api/projects/p1/archived");
  expect(calls[1]).toBe("/api/projects/p1/archived?q=lap+an&cursor=2026-12-11T00%3A00%3A00Z%2Cabc");
});
