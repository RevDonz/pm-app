import { expect, test, vi } from "vitest";
import { ApiError } from "./api";
import {
  breadcrumb,
  highlight,
  INITIAL_PALETTE,
  liveText,
  localTaskMatches,
  mergeTaskResults,
  paletteReducer,
  parseQuery,
  searchErrorText,
  textMatches,
  type PaletteState,
  whenFound,
} from "./palette";
import type { Item, SearchResult } from "./types";

const item = (n: number, title: string, extra: Partial<Item> = {}): Item =>
  ({
    id: `id-${n}`,
    project_id: "p1",
    number: n,
    key: `BIL-${n}`,
    type: "task",
    title,
    status_id: "s1",
    priority: "none",
    sort_key: "a0",
    due_date: null,
    assignee_ids: [],
    label_ids: [],
    created_by: "u",
    requester: null, requesters: [],
    bug: null,
    version: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: `2026-12-0${(n % 9) + 1}T00:00:00Z`,
    ...extra,
  }) as Item;

const result = (it: Item, match: SearchResult["match"] = "title", snippet: SearchResult["snippet"] = null): SearchResult => ({
  item: it,
  project: { id: it.project_id, key: it.key.split("-")[0], name: "Proyek", emoji: "📦" },
  match,
  snippet,
});

test("paletteReducer: Esc and Backspace on empty input go up one level; Esc at the top closes", () => {
  let s: PaletteState = paletteReducer(INITIAL_PALETTE, { type: "open" });
  expect(s.open).toBe(true);
  s = paletteReducer(s, { type: "query", query: "ubah" });
  s = paletteReducer(s, { type: "push", level: "status" });
  expect(s.query).toBe("");
  expect(breadcrumb(s)).toBe("Ubah status ›");

  // Backspace with text typed in the level does nothing to the stack.
  s = paletteReducer(s, { type: "query", query: "do" });
  expect(paletteReducer(s, { type: "backspace" })).toBe(s);
  s = paletteReducer(s, { type: "query", query: "" });

  // Backspace on an empty input: up one level, the parent's query comes back.
  const up = paletteReducer(s, { type: "backspace" });
  expect(up.stack).toEqual([]);
  expect(up.query).toBe("ubah");
  expect(up.open).toBe(true);
  expect(breadcrumb(up)).toBe("");

  // Esc inside a level: up one level, still open.
  const esc = paletteReducer(s, { type: "escape" });
  expect(esc.stack).toEqual([]);
  expect(esc.open).toBe(true);

  // Esc at the top closes and resets.
  const closed = paletteReducer(esc, { type: "escape" });
  expect(closed.open).toBe(false);
  expect(closed.query).toBe("");
  // Backspace at the top on an empty input changes nothing.
  const top = paletteReducer(INITIAL_PALETTE, { type: "open" });
  expect(paletteReducer(top, { type: "backspace" })).toBe(top);
});

test("paletteReducer: the archive level keeps the query; a nested breadcrumb lists every level", () => {
  let s = paletteReducer(INITIAL_PALETTE, { type: "open" });
  s = paletteReducer(s, { type: "query", query: "faktur" });
  s = paletteReducer(s, { type: "push", level: "archive", keepQuery: true });
  expect(s.query).toBe("faktur");
  expect(breadcrumb(s)).toBe("Cari di arsip ›");
  // Opening again starts at the top with an empty input.
  s = paletteReducer(paletteReducer(s, { type: "close" }), { type: "open" });
  expect(s).toEqual({ ...INITIAL_PALETTE, open: true, session: s.session });
});

test("'>' shows only commands", () => {
  expect(parseQuery("> tema")).toEqual({ commandsOnly: true, text: "tema" });
  expect(parseQuery(">")).toEqual({ commandsOnly: true, text: "" });
  expect(parseQuery("  faktur bulanan ")).toEqual({ commandsOnly: false, text: "faktur bulanan" });
  expect(parseQuery("a > b")).toEqual({ commandsOnly: false, text: "a > b" });
});

test("textMatches: every word, case-insensitive", () => {
  expect(textMatches("Ganti tema", "TEMA")).toBe(true);
  expect(textMatches("Ganti tema", "ti te")).toBe(true);
  expect(textMatches("Ganti tema", "status")).toBe(false);
  expect(textMatches("Ganti tema", "")).toBe(true);
});

test("localTaskMatches: key or title substring, exact key first, at most max", () => {
  const items = [item(1, "Faktur bulanan"), item(14, "Laporan faktur"), item(2, "Lain"), item(142, "Rapikan")];
  expect(localTaskMatches(items, "faktur").map((i) => i.key)).toEqual(["BIL-1", "BIL-14"]);
  expect(localTaskMatches(items, "bil-14").map((i) => i.key)).toEqual(["BIL-14", "BIL-142"]);
  expect(localTaskMatches(items, "14").map((i) => i.key).sort()).toEqual(["BIL-14", "BIL-142"]);
  expect(localTaskMatches(items, "a", 2)).toHaveLength(2);
  expect(localTaskMatches(items, "  ")).toEqual([]);
});

test("mergeTaskResults: local rows first (live copy), server extras after, deduplicated, at most 20", () => {
  const local = [item(1, "Faktur lokal"), item(2, "Faktur dua")];
  const server = [
    result(item(9, "Dari server"), "comment", [{ text: "…isi ", hit: false }, { text: "faktur", hit: true }]),
    result(item(1, "Faktur lama di server"), "description", [{ text: "faktur", hit: true }]),
  ];
  const rows = mergeTaskResults(local, server);
  expect(rows.map((r) => r.item.key)).toEqual(["BIL-1", "BIL-2", "BIL-9"]);
  // The store's copy wins (fresher), the server's snippet is kept.
  expect(rows[0].item.title).toBe("Faktur lokal");
  expect(rows[0].match).toBe("description");
  expect(rows[0].snippet).toEqual([{ text: "faktur", hit: true }]);
  expect(rows[1].project).toBeNull(); // local only: the caller's project
  expect(rows[2].project?.key).toBe("BIL");

  const many = Array.from({ length: 30 }, (_, i) => result(item(100 + i, `T ${i}`)));
  expect(mergeTaskResults([], many)).toHaveLength(20);
  expect(mergeTaskResults(local, many, 5)).toHaveLength(5);
});

test("highlight: marks every occurrence of every word, case-insensitive, merged", () => {
  expect(highlight("Faktur bulan Faktur", "faktur")).toEqual([
    { text: "Faktur", hit: true },
    { text: " bulan ", hit: false },
    { text: "Faktur", hit: true },
  ]);
  expect(highlight("abcdef", "bc cd")).toEqual([
    { text: "a", hit: false },
    { text: "bcd", hit: true },
    { text: "ef", hit: false },
  ]);
  expect(highlight("Judul", "")).toEqual([{ text: "Judul", hit: false }]);
});

test("liveText and searchErrorText", () => {
  expect(liveText({ q: "x", pending: true, error: null, count: 3 })).toBe("Mencari…");
  expect(liveText({ q: "x", pending: false, error: null, count: 8 })).toBe("8 hasil");
  expect(liveText({ q: "zz", pending: false, error: null, count: 0 })).toBe('Tidak ada yang cocok dengan "zz".');
  expect(liveText({ q: "x", pending: false, error: "Pencarian gagal. Coba lagi.", count: 2 })).toBe("Pencarian gagal. Coba lagi.");
  expect(liveText({ q: "", pending: false, error: null, count: 4 })).toBe("");

  expect(searchErrorText(new ApiError(503, "search_timeout", "Pencarian terlalu lama. Coba kata kunci yang lebih spesifik."))).toBe(
    "Pencarian terlalu lama. Coba kata kunci yang lebih spesifik.",
  );
  expect(searchErrorText(new ApiError(429, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."))).toBe(
    "Terlalu banyak permintaan. Coba lagi sebentar lagi.",
  );
  expect(searchErrorText(new ApiError(500, "internal", "Terjadi kesalahan pada server"))).toBe("Pencarian gagal. Coba lagi.");
  expect(searchErrorText(new ApiError(0, "network", "x"))).toBe("Pencarian gagal. Coba lagi.");
});

test("paletteKeyAction: Ctrl+K and ⌘K toggle, a held key is swallowed, other chords pass", async () => {
  const { paletteKeyAction } = await import("./palette");
  const k = (o: Partial<KeyboardEvent>) => ({ key: "k", code: "KeyK", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...o });
  expect(paletteKeyAction(k({ ctrlKey: true }))).toBe("toggle");
  expect(paletteKeyAction(k({ metaKey: true }))).toBe("toggle");
  expect(paletteKeyAction(k({ metaKey: true, key: "K" }))).toBe("toggle");
  expect(paletteKeyAction(k({ ctrlKey: true, key: "л" }))).toBe("toggle"); // Cyrillic layout, same physical key
  expect(paletteKeyAction(k({ ctrlKey: true, repeat: true }))).toBe("swallow");
  expect(paletteKeyAction(k({}))).toBeNull();
  expect(paletteKeyAction(k({ ctrlKey: true, shiftKey: true }))).toBeNull();
  expect(paletteKeyAction(k({ ctrlKey: true, key: "j", code: "KeyJ" }))).toBeNull();
});

test("whenFound: polls until found, gives up after its time, and stops when cancelled", () => {
  vi.useFakeTimers();
  try {
    let value: string | null = null;
    const then = vi.fn();
    whenFound(() => value, then, 1_000);
    vi.advanceTimersByTime(200);
    value = "ok";
    vi.advanceTimersByTime(50);
    expect(then).toHaveBeenCalledWith("ok");

    // Cancelled (the palette went away, or the user navigated elsewhere): never called.
    value = null;
    const late = vi.fn();
    const cancel = whenFound(() => value, late, 5_000);
    vi.advanceTimersByTime(100);
    cancel();
    value = "too late";
    vi.advanceTimersByTime(5_000);
    expect(late).not.toHaveBeenCalled();

    // Not found in time.
    value = null;
    const never = vi.fn();
    whenFound(() => value, never, 300);
    vi.advanceTimersByTime(400);
    value = "after";
    vi.advanceTimersByTime(1_000);
    expect(never).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
