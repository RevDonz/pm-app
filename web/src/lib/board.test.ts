import { describe, expect, test } from "vitest";
import type { Item } from "./types";
import { compareItems, daysLeft, emailStatus, formatDueDate, categoryEmoji, canQuickAdd, columnPage, fullIndex, OPEN_COLUMN_PAGE, openColumnIndex, visibleCards } from "./board";

const it = (id: string, sort_key: string) => ({ id, sort_key }) as Item;

describe("compareItems", () => {
  test("orders by sort_key with plain string comparison, then id", () => {
    // "C" collation: uppercase sorts before lowercase, digits before letters.
    const list = [it("2", "a1"), it("1", "Zz"), it("3", "a0V"), it("5", "a1"), it("4", "a0")];
    list.sort(compareItems);
    expect(list.map((x) => x.id)).toEqual(["1", "4", "3", "2", "5"]);
  });
  test("is not locale-aware", () => {
    expect(compareItems(it("1", "B"), it("2", "a"))).toBeLessThan(0);
  });
});

describe("daysLeft", () => {
  const now = Date.parse("2026-12-10T00:00:00Z");
  test("rounds up partial days", () => {
    expect(daysLeft("2026-12-17T00:00:00Z", now)).toBe(7);
    expect(daysLeft("2026-12-16T00:05:00Z", now)).toBe(7);
    expect(daysLeft("2026-12-10T00:00:01Z", now)).toBe(1);
  });
  test("a fresh 7-day round reads 7 even when the clock is up to a minute stale", () => {
    const created = Date.parse("2026-12-10T00:00:00Z");
    const expires = new Date(created + 7 * 86_400_000).toISOString();
    expect(daysLeft(expires, created)).toBe(7);
    expect(daysLeft(expires, created - 59_000)).toBe(7);
    expect(daysLeft(expires, created + 3_600_000)).toBe(7);
    expect(daysLeft(expires, created + 86_400_000 + 60_000)).toBe(6);
  });
  test("never negative", () => {
    expect(daysLeft("2026-12-09T00:00:00Z", now)).toBe(0);
  });
});

describe("emailStatus", () => {
  test("maps outbox status to a label", () => {
    expect(emailStatus("sent")).toEqual({ label: "terkirim", tone: "neutral" });
    expect(emailStatus("failed")).toEqual({ label: "gagal", tone: "danger" });
    expect(emailStatus("queued")).toEqual({ label: "mengirim…", tone: "neutral" });
    expect(emailStatus("sending")).toEqual({ label: "mengirim…", tone: "neutral" });
    expect(emailStatus("whatever")).toBeNull();
    expect(emailStatus(undefined)).toBeNull();
  });
});

describe("formatDueDate", () => {
  test("Indonesian format in Asia/Jakarta", () => {
    expect(formatDueDate("2026-12-10")).toBe("10 Des 2026");
    expect(formatDueDate("2026-01-05")).toBe("5 Jan 2026");
    expect(formatDueDate(null)).toBe("");
  });
});

describe("categories", () => {
  test("emoji per category", () => {
    expect(categoryEmoji("awaiting_confirmation")).toBe("⏳");
    expect(categoryEmoji("cancelled")).toBe("🚫");
  });
  test("quick-add only where the server accepts new items", () => {
    expect(canQuickAdd("unstarted")).toBe(true);
    expect(canQuickAdd("backlog")).toBe(true);
    expect(canQuickAdd("awaiting_confirmation")).toBe(false);
    expect(canQuickAdd("done")).toBe(false);
    expect(canQuickAdd("cancelled")).toBe(false);
  });
});

describe("visibleCards (long Done/Dibatalkan columns)", () => {
  const card = (id: string, sort_key: string, updated_at: string) => ({ id, sort_key, updated_at }) as Item;
  // Column order a..e by sort_key; updated_at decides which are "latest".
  const col = [
    card("a", "a0", "2026-12-01T00:00:00Z"),
    card("b", "a1", "2026-12-05T00:00:00Z"),
    card("c", "a2", "2026-12-02T00:00:00Z"),
    card("d", "a3", "2026-12-04T00:00:00Z"),
    card("e", "a4", "2026-12-03T00:00:00Z"),
  ];
  test("done and cancelled show the most recently updated cards, in column order", () => {
    for (const cat of ["done", "cancelled"] as const) {
      const v = visibleCards(col, cat, 3);
      expect(v.shown.map((x) => x.id)).toEqual(["b", "d", "e"]);
      expect(v.hidden).toBe(2);
    }
  });
  test("short columns are never capped", () => {
    expect(visibleCards(col, "started", 5)).toEqual({ shown: col, hidden: 0 });
    expect(visibleCards(col, "done", 5)).toEqual({ shown: col, hidden: 0 });
  });
  test("an open column shows its first cards, in column order (a prefix), whatever their updated_at", () => {
    for (const cat of ["backlog", "unstarted", "started", "review", "awaiting_confirmation"] as const) {
      const v = visibleCards(col, cat, 3);
      expect(v.shown.map((x) => x.id)).toEqual(["a", "b", "c"]);
      expect(v.hidden).toBe(2);
    }
  });
  test("an open column also shows a pinned card past its page, in column order; Done ignores pins", () => {
    const v = visibleCards(col, "started", 2, (c) => c.id === "e");
    expect(v.shown.map((x) => x.id)).toEqual(["a", "b", "e"]);
    expect(v.hidden).toBe(2);
    expect(visibleCards(col, "done", 3, (c) => c.id === "a").shown.map((x) => x.id)).toEqual(["b", "d", "e"]);
  });
  test("page sizes: 50 for Done and Dibatalkan, a smaller page for open columns", () => {
    expect(columnPage("done")).toBe(50);
    expect(columnPage("cancelled")).toBe(50);
    expect(columnPage("unstarted")).toBe(OPEN_COLUMN_PAGE);
    expect(OPEN_COLUMN_PAGE).toBeLessThan(50);
  });
  test("ties on updated_at keep the higher id", () => {
    const tie = [card("a", "a0", "2026-12-01T00:00:00Z"), card("b", "a1", "2026-12-01T00:00:00Z")];
    expect(visibleCards(tie, "done", 1).shown.map((x) => x.id)).toEqual(["b"]);
  });
  test("mixed zones rank by instant: a fresh optimistic 'Z' stamp beats older '+07:00' api stamps", () => {
    // The api on a WIB host writes "+07:00"; a drop stamps the card with toISOString() ("Z").
    // As text every "…Z" of the same day sorts below "…T13…+07:00", so the moved card looked oldest.
    const wib = [
      card("a", "a0", "2026-12-11T13:40:46.51123+07:00"),
      card("b", "a1", "2026-12-11T13:40:46.51124+07:00"),
      card("c", "a2", "2026-12-11T13:40:46.51125+07:00"),
      card("m", "a3", "2026-12-11T06:40:47.000Z"), // just moved: 1 s after the others
    ];
    expect(visibleCards(wib, "done", 3).shown.map((x) => x.id)).toEqual(["b", "c", "m"]);
    // The same instant in either zone ties, and the id decides.
    const same = [card("a", "a0", "2026-12-11T06:40:46.511Z"), card("b", "a1", "2026-12-11T13:40:46.511+07:00"), card("c", "a2", "2026-12-01T00:00:00Z")];
    expect(visibleCards(same, "done", 1).shown.map((x) => x.id)).toEqual(["b"]);
    expect(visibleCards(same, "done", 2).shown.map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("fullIndex (drop index on a capped column → index in the whole column)", () => {
  // Whole column without the dragged card: a b c d e; shown: b d.
  const full = ["a", "b", "c", "d", "e"];
  const shown = ["b", "d"];
  test("before a shown card lands right before it", () => {
    expect(fullIndex(shown, full, 0)).toBe(1);
    expect(fullIndex(shown, full, 1)).toBe(3);
  });
  test("after the last shown card is the end of the column", () => {
    expect(fullIndex(shown, full, 2)).toBeNull();
  });
  test("an uncapped column maps 1:1", () => {
    expect(fullIndex(full, full, 2)).toBe(2);
    expect(fullIndex(full, full, 5)).toBeNull();
  });
});

describe("openColumnIndex (drop index on an open column: its first cards plus pinned ones)", () => {
  // Whole column without the dragged card: a b c d e f; shown: a b (the page) and e (pinned).
  const full = ["a", "b", "c", "d", "e", "f"];
  test("only the first cards shown: the same index, past the last one right after it", () => {
    expect(openColumnIndex(["a", "b"], full, 0)).toBe(0);
    expect(openColumnIndex(["a", "b"], full, 1)).toBe(1);
    expect(openColumnIndex(["a", "b"], full, 2)).toBe(2);
  });
  test("a pinned card further down: before it lands before it, past it right after it (not the column end)", () => {
    expect(openColumnIndex(["a", "b", "e"], full, 2)).toBe(4);
    expect(openColumnIndex(["a", "b", "e"], full, 3)).toBe(5);
    expect(openColumnIndex(["a", "b", "e"], ["a", "b", "c", "d", "e", "f", "g"], 3)).toBe(5);
  });
  test("an empty column takes the top", () => {
    expect(openColumnIndex([], [], 0)).toBe(0);
  });
});

