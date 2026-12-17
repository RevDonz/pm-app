import { describe, expect, test } from "vitest";
import type { Item, Relation, StatusCategory } from "./types";
import { todayWIB } from "./wib";
import {
  axisTicks,
  barCut,
  barGeometry,
  barName,
  barTooltip,
  blockArrows,
  blockInfo,
  canEditGantt,
  datesText,
  dragDates,
  firstMonday,
  firstSaturday,
  ganttRange,
  ganttRows,
  ganttZoomOf,
  isConflict,
  labelPlace,
  openingRow,
  PX_PER_DAY,
  rangeText,
  stretchRange,
  workdaysAfter,
  type BarGeom,
} from "./gantt";

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "started", priority: "none",
    sort_key: `a${String(n).padStart(5, "0")}`, due_date: null, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const dated = (n: number, start: string | null, due: string | null, over: Partial<Item> = {}) => item(n, { start_date: start, due_date: due, ...over });
const blocks = (from: string, to: string, kind: Relation["kind"] = "blocks"): Relation => ({
  id: `${from}-${to}`, project_id: "p1", kind, from_item_id: from, to_item_id: to, created_at: "2026-12-10T00:00:00Z",
});
const TODAY = "2026-12-12";

test("ganttZoomOf reads gz=, week by default", () => {
  expect(PX_PER_DAY).toEqual({ day: 32, week: 14, month: 4 });
  for (const z of ["day", "week", "month"]) expect(ganttZoomOf(new URLSearchParams(`gz=${z}`))).toBe(z);
  expect(ganttZoomOf(new URLSearchParams())).toBe("week");
  expect(ganttZoomOf(new URLSearchParams("gz=toString"))).toBe("week");
});

describe("ganttRows", () => {
  const keys = (list: Item[], parentKeyOf: (id: string) => string | undefined = () => undefined) => {
    const r = ganttRows(list, parentKeyOf);
    return { rows: r.rows.map((x) => `${"  ".repeat(x.depth)}${x.item.key}${x.parentKey ? ` ↳ ${x.parentKey}` : ""}`), unscheduled: r.unscheduled.map((i) => i.key) };
  };

  test("ganttRows: start, then due, then board order; sub-task under its parent; orphaned sub-task top level with parentKey", () => {
    const list = [
      item(9),
      dated(1, "2026-12-15", "2026-12-22"),
      dated(2, "2026-12-15", "2026-12-18"),
      dated(3, "2026-12-15", "2026-12-18", { sort_key: "a00001" }),
      dated(4, "2026-12-10", null),
      dated(5, "2026-12-20", "2026-12-21", { parent_id: "i4" }), // its parent is drawn: right under it
      dated(6, "2026-12-11", "2026-12-12", { parent_id: "gone" }), // its parent is filtered out
      item(8, { sort_key: "a0" }),
    ];
    expect(keys(list, (id) => (id === "i6" ? "BIL-140" : id === "i5" ? "BIL-4" : undefined))).toEqual({
      rows: ["BIL-4", "  BIL-5", "BIL-6 ↳ BIL-140", "BIL-3", "BIL-2", "BIL-1"],
      unscheduled: ["BIL-8", "BIL-9"],
    });
  });

  test("a task with only a due date sorts by it; a sub-task of an undated parent is top level; nothing is lost in a cycle of parents", () => {
    expect(keys([dated(1, null, "2026-12-16"), dated(2, "2026-12-15", "2026-12-30"), dated(3, "2026-12-17", null)]).rows).toEqual(["BIL-2", "BIL-1", "BIL-3"]);
    const undatedParent = keys([item(1), dated(2, "2026-12-15", null, { parent_id: "i1" })], () => "BIL-1");
    expect(undatedParent).toEqual({ rows: ["BIL-2 ↳ BIL-1"], unscheduled: ["BIL-1"] });
    const cycle = keys([dated(1, "2026-12-15", null, { parent_id: "i2" }), dated(2, "2026-12-16", null, { parent_id: "i1" })]);
    expect(cycle.rows.map((r) => r.trim())).toEqual(["BIL-1", "BIL-2"]);
    const three = keys([dated(1, "2026-12-15", null), dated(2, "2026-12-16", null, { parent_id: "i1" }), dated(3, "2026-12-17", null, { parent_id: "i2" })], () => "BIL-2");
    expect(three.rows).toEqual(["BIL-1", "  BIL-2", "BIL-3 ↳ BIL-2"]);
  });
});

describe("ganttRange", () => {
  test("ganttRange: min start − 7 … max due + 14; due 2099 clamps to 1096 days with today inside; no dates → today−7 … today+14", () => {
    expect(ganttRange([dated(1, "2026-12-08", "2026-12-20"), dated(2, "2026-12-10", "2027-01-05"), item(3)], TODAY)).toEqual({ start: "2026-12-01", end: "2027-01-19" });
    expect(ganttRange([dated(1, "2026-12-08", "2099-01-01")], TODAY)).toEqual({ start: "2026-12-01", end: "2029-11-30" }); // 1096 days
    expect(ganttRange([item(1)], TODAY)).toEqual({ start: "2026-12-05", end: "2026-12-26" });
    expect(ganttRange([], TODAY)).toEqual({ start: "2026-12-05", end: "2026-12-26" });
  });

  test("ganttRange with now 2026-12-31T18:30Z uses today 2027-01-01", () => {
    const today = todayWIB(Date.parse("2026-12-31T18:30:00Z"));
    expect(today).toBe("2027-01-01");
    expect(ganttRange([], today)).toEqual({ start: "2026-12-25", end: "2027-01-15" });
  });

  test("today is always inside: everything long past, everything far ahead, a start years ago", () => {
    for (const it of [dated(1, "2026-01-05", "2026-02-01"), dated(1, "2027-06-01", "2027-06-10"), dated(1, "1999-01-01", "2026-12-20"), dated(1, "2060-01-01", null), dated(1, null, "2001-01-01")]) {
      const r = ganttRange([it], TODAY);
      expect(r.start <= TODAY && TODAY <= r.end, JSON.stringify([it.start_date, it.due_date, r])).toBe(true);
      expect((Date.parse(r.end) - Date.parse(r.start)) / 864e5 + 1).toBeLessThanOrEqual(1096);
    }
    expect(ganttRange([dated(1, "1999-01-01", "2026-12-20")], TODAY).start).toBe("2024-12-12"); // today − 730
  });

  test("old data with due before start still fits", () => {
    expect(ganttRange([dated(1, "2026-12-22", "2026-12-15")], TODAY)).toEqual({ start: "2026-12-05", end: "2027-01-05" });
  });
});

describe("barGeometry", () => {
  const range = { start: "2026-12-08", end: "2027-01-31" };

  test("barGeometry day zoom: range 2026-12-08…, start 15, due 22 → x 224, w 256; milestone; start-only one day", () => {
    expect(barGeometry(dated(1, "2026-12-15", "2026-12-22"), range, "day")).toEqual({ kind: "range", x: 224, w: 256 });
    expect(barGeometry(dated(1, "2026-12-15", "2026-12-22"), range, "week")).toEqual({ kind: "range", x: 98, w: 112 });
    expect(barGeometry(dated(1, "2026-12-15", "2026-12-22"), range, "month")).toEqual({ kind: "range", x: 28, w: 32 });
    expect(barGeometry(dated(1, null, "2026-12-15"), range, "day")).toEqual({ kind: "milestone", x: 224, w: 32 });
    expect(barGeometry(dated(1, "2026-12-15", null), range, "day")).toEqual({ kind: "start-only", x: 224, w: 32 });
    expect(barGeometry(dated(1, "2026-12-15", "2026-12-15"), range, "day")).toEqual({ kind: "range", x: 224, w: 32 });
    expect(barGeometry(item(1), range, "day")).toBeNull();
  });

  test("at the edges: the first and last day, clipped on one side or both, and null when wholly outside", () => {
    const days = 55;
    expect(barGeometry(dated(1, "2026-12-08", "2026-12-08"), range, "day")).toEqual({ kind: "range", x: 0, w: 32 });
    expect(barGeometry(dated(1, null, "2027-01-31"), range, "day")).toEqual({ kind: "milestone", x: (days - 1) * 32, w: 32 });
    expect(barGeometry(dated(1, "2026-11-01", "2026-12-09"), range, "day")).toEqual({ kind: "range", x: 0, w: 64 });
    expect(barGeometry(dated(1, "2027-01-30", "2099-01-01"), range, "day")).toEqual({ kind: "range", x: (days - 2) * 32, w: 64 });
    const longer = dated(1, "2000-01-01", "2099-01-01");
    expect(barGeometry(longer, range, "day")).toEqual({ kind: "range", x: 0, w: days * 32 });
    expect(barCut(longer, range)).toEqual({ start: true, end: true });
    expect(barCut(dated(1, "2026-12-08", "2027-01-31"), range)).toEqual({ start: false, end: false });
    expect(barGeometry(dated(1, "2027-02-01", "2027-02-02"), range, "day")).toBeNull();
    expect(barGeometry(dated(1, null, "2026-12-07"), range, "day")).toBeNull();
  });

  test("due before start (old data): drawn from the earlier to the later date", () => {
    expect(barGeometry(dated(1, "2026-12-22", "2026-12-15"), range, "day")).toEqual({ kind: "range", x: 224, w: 256 });
  });
});

test("isConflict: B starts on A's due → true; A done → false; start-only A → false", () => {
  const a = dated(1, "2026-12-10", "2026-12-15");
  const b = dated(2, "2026-12-15", "2026-12-20");
  expect(isConflict(a, b, "started")).toBe(true);
  expect(isConflict(a, dated(2, "2026-12-16", null), "started")).toBe(false);
  expect(isConflict(a, dated(2, null, "2026-12-14"), "started")).toBe(true); // a milestone can conflict (R21)
  expect(isConflict(a, item(2), "started")).toBe(false);
  for (const c of ["done", "cancelled"] as StatusCategory[]) expect(isConflict(a, b, c)).toBe(false);
  expect(isConflict(dated(1, "2026-12-10", null), b, "started")).toBe(false);
  expect(isConflict({ ...a, archived_at: "2026-12-11T00:00:00Z" }, b, "started")).toBe(false);
});

test("blockInfo: open blockers by number, the conflicting ones apart; done, archived and off-board blockers never count", () => {
  const items = new Map(
    [
      dated(1, "2026-12-10", "2026-12-15"),
      dated(2, "2026-12-10", "2026-12-12"),
      dated(3, "2026-12-10", "2026-12-30", { status_id: "done" }),
      dated(4, "2026-12-15", "2026-12-20"),
      item(5),
      item(6),
    ].map((i) => [i.id, i]),
  );
  const category = (id: string) => id as StatusCategory;
  const info = blockInfo([blocks("i5", "i4"), blocks("i2", "i4"), blocks("i1", "i4"), blocks("i3", "i4"), blocks("gone", "i4"), blocks("i1", "i2", "relates_to")], items, category);
  expect([...info.blockedBy]).toEqual([["i4", "BIL-1, BIL-2, BIL-5"]]);
  expect([...info.conflictWith]).toEqual([["i4", "BIL-1"]]);
  expect([...info.pairs.keys()]).toEqual(["i1>i4"]);
  const many = blockInfo([1, 2, 5, 6].map((n) => blocks(`i${n}`, "i4")), items, category);
  expect(many.blockedBy.get("i4")).toBe("BIL-1, BIL-2 dan 2 lainnya");
  // A finished task is neither blocked nor in conflict (amended R21).
  for (const status_id of ["done", "cancelled"]) {
    const closed = blockInfo([blocks("i1", "i4")], new Map(items).set("i4", { ...items.get("i4")!, status_id }), category);
    expect([closed.blockedBy.size, closed.conflictWith.size, closed.pairs.size]).toEqual([0, 0, 0]);
  }
});

test("openingRow: the first across today, else the first later, else the last; a sub-task's parent", () => {
  const at = (list: Item[]) => openingRow(ganttRows(list, () => undefined).rows, TODAY);
  const past = dated(1, "2026-11-01", "2026-11-05");
  const later = dated(3, "2026-12-20", null);
  expect(at([past, dated(2, "2026-12-01", "2026-12-12"), later])).toBe(1);
  expect(at([past, dated(2, null, "2026-12-12"), later])).toBe(1);
  expect(at([past, dated(2, "2026-11-02", "2026-12-11"), later])).toBe(2);
  expect(at([past, dated(2, "2026-11-02", "2026-12-11")])).toBe(1);
  expect(at([past, dated(2, "2026-11-02", "2026-11-10"), dated(4, "2026-12-01", "2026-12-20", { parent_id: "i2" })])).toBe(1);
});

describe("blockArrows", () => {
  const H = 40;
  const bar = (x: number, w: number): BarGeom => ({ kind: "range", x, w });
  const run = (rels: Relation[], bars: Record<string, BarGeom>, over: Partial<Parameters<typeof blockArrows>[0]> = {}) =>
    blockArrows({
      relations: rels,
      rowIndex: new Map(Object.keys(bars).map((id, i) => [id, i])),
      geometry: (id) => bars[id] ?? null,
      viewport: { top: 0, bottom: 400, left: 0, right: 1000 },
      rowHeight: H,
      conflict: () => false,
      ...over,
    });

  test("blockArrows: only blocks; a pair off screen is skipped; 600 pairs → 500 and truncated", () => {
    const bars = { a: bar(0, 100), b: bar(200, 100) };
    expect(run([blocks("a", "b"), blocks("b", "a", "relates_to"), blocks("a", "b", "duplicate_of")], bars).arrows).toEqual([{ from: "a", to: "b", d: "M100 20H108V60H200", conflict: false }]);
    expect(run([blocks("a", "b")], bars, { viewport: { top: 400, bottom: 800, left: 0, right: 1000 } }).arrows).toEqual([]);
    expect(run([blocks("a", "b")], bars, { viewport: { top: 0, bottom: 400, left: 300, right: 1000 } }).arrows).toEqual([]);
    // One end has no bar (undated, filtered away or outside the range).
    expect(run([blocks("a", "zzz")], bars)).toEqual({ arrows: [], truncated: false });

    const pairs: Relation[] = [];
    for (let i = 0; i < 600; i++) pairs.push(blocks("a", `b${i}`));
    const many: Record<string, BarGeom> = { a: bar(0, 100) };
    for (let i = 0; i < 600; i++) many[`b${i}`] = bar(200, 100);
    const viewport = { top: 0, bottom: 601 * H, left: 0, right: 1000 };
    const out = run(pairs, many, { viewport });
    expect(out.arrows).toHaveLength(500);
    expect(out.truncated).toBe(true);
    expect(run(pairs.slice(0, 500), many, { viewport })).toMatchObject({ truncated: false, arrows: { length: 500 } });
    // The limit never leaves out a conflict: the last pair is one, and comes first.
    const clash = run(pairs, many, { viewport, conflict: (_, t) => t === "b599" });
    expect(clash.arrows[0]).toMatchObject({ to: "b599", conflict: true });
    expect(clash.arrows.filter((a) => a.conflict)).toHaveLength(1);
  });

  test("an arrow whose ends are both off screen is drawn when it crosses the viewport", () => {
    const bars: Record<string, BarGeom> = {};
    for (let i = 0; i < 100; i++) bars[`r${i}`] = bar(i * 10, 50);
    const viewport = { top: 50 * H, bottom: 60 * H, left: 0, right: 2000 };
    expect(run([blocks("r0", "r99")], bars, { viewport }).arrows).toHaveLength(1);
    // Its vertical part runs at x = 58: not inside this one.
    expect(run([blocks("r0", "r99")], bars, { viewport: { ...viewport, left: 100 } }).arrows).toEqual([]);
  });

  test("B starting before A ends goes around, up or down; a milestone is joined at its points; conflicts are marked", () => {
    const bars: Record<string, BarGeom> = { a: bar(100, 100), b: bar(150, 100) };
    const conflict = (f: string, t: string) => f === "a" && t === "b";
    expect(run([blocks("a", "b")], bars, { conflict }).arrows).toEqual([{ from: "a", to: "b", d: "M200 20H208V40H142V60H150", conflict: true }]);
    expect(run([blocks("b", "a")], bars).arrows[0].d).toBe("M250 60H258V40H92V20H100");
    expect(run([blocks("a", "b")], { a: { kind: "milestone", x: 100, w: 14 }, b: { kind: "milestone", x: 200, w: 14 } }).arrows[0].d).toBe("M116 20H124V60H198");
    // A start-only bar is drawn 28 px wide at least: the arrow leaves its end.
    expect(run([blocks("a", "b")], { a: { kind: "start-only", x: 100, w: 4 }, b: bar(200, 10) }).arrows[0].d).toBe("M128 20H136V60H200");
  });
});

test("barName and barTooltip strings", () => {
  const range = dated(142, "2026-12-15", "2026-12-22", { title: "Ekspor PDF" });
  expect(barName(range)).toBe("BIL-142 Ekspor PDF, 15–22 Des, 8 hari");
  expect(barName(range, { blockedBy: "BIL-140" })).toBe("BIL-142 Ekspor PDF, 15–22 Des, 8 hari, diblokir oleh BIL-140");
  expect(barName(range, { blockedBy: "BIL-140", conflictWith: "BIL-140" })).toBe("BIL-142 Ekspor PDF, 15–22 Des, 8 hari, diblokir oleh BIL-140, bentrok: mulai sebelum tenggat BIL-140");
  const milestone = { ...range, start_date: null };
  expect(barName(milestone)).toBe("BIL-142 Ekspor PDF, tenggat Sel, 22 Des");
  expect(barName(milestone, { blockedBy: "BIL-140" })).toBe("BIL-142 Ekspor PDF, tenggat Sel, 22 Des, diblokir oleh BIL-140");
  const open = { ...range, due_date: null };
  expect(barName(open)).toBe("BIL-142 Ekspor PDF, mulai Sel, 15 Des, belum ada tenggat");

  expect(barTooltip(range)).toBe("BIL-142 · Sel 15 Des – Sel 22 Des · 8 hari");
  expect(barTooltip({ ...range, due_date: "2026-12-15" })).toBe("BIL-142 · Sel 15 Des · 1 hari");
  expect(barTooltip(milestone)).toBe("BIL-142 · Tenggat Sel 22 Des");
  expect(barTooltip(open)).toBe("BIL-142 · Mulai Sel 15 Des · Belum ada tenggat");

  expect(rangeText("2026-12-15", "2026-12-22")).toBe("15–22 Des");
  expect(rangeText("2026-11-28", "2026-12-03")).toBe("28 Nov – 3 Des");
  expect(rangeText("2026-12-22", "2026-12-22")).toBe("22 Des");
  expect(rangeText("2026-12-28", "2027-01-03")).toBe("28 Des 2026 – 3 Jan 2027");
});

test("workdaysAfter('2026-12-11', 4) === '2026-12-17'", () => {
  expect(workdaysAfter("2026-12-11", 4)).toBe("2026-12-17"); // a Friday
  expect(workdaysAfter("2026-12-12", 1)).toBe("2026-12-14"); // a Saturday
  expect(workdaysAfter("2026-12-14", 0)).toBe("2026-12-14");
});

test("firstSaturday and firstMonday from every weekday", () => {
  // 2026-12-07 is a Monday. A Sunday start lies inside a weekend: its Saturday is the day before.
  const week = [7, 8, 9, 10, 11, 12, 13].map((d) => `2026-12-${String(d).padStart(2, "0")}`);
  expect(week.map(firstSaturday)).toEqual([5, 4, 3, 2, 1, 0, -1]);
  expect(week.map(firstMonday)).toEqual([0, 6, 5, 4, 3, 2, 1]);
});

describe("axisTicks", () => {
  const labels = (t: { label: string; x: number }[]) => t.map((x) => [x.label, x.x]);

  test("day: months over days; week: months over Mondays; month: years over months", () => {
    const day = axisTicks({ start: "2026-12-30", end: "2027-01-03" }, "day", { left: 0, right: 9999 });
    expect(labels(day.top)).toEqual([["Des 2026", 0], ["Jan 2027", 64]]);
    expect(day.bottom.map((t) => [t.label, t.sub, t.x, t.w])).toEqual([["30", "Rab", 0, 32], ["31", "Kam", 32, 32], ["1", "Jum", 64, 32], ["2", "Sab", 96, 32], ["3", "Min", 128, 32]]);
    const week = axisTicks({ start: "2026-12-12", end: "2026-12-29" }, "week", { left: 0, right: 9999 });
    expect(labels(week.bottom)).toEqual([["14 Des", 28], ["21 Des", 126], ["28 Des", 224]]);
    const month = axisTicks({ start: "2026-11-15", end: "2027-01-31" }, "month", { left: 0, right: 9999 });
    expect(labels(month.top)).toEqual([["2026", 0], ["2027", 47 * 4]]);
    expect(labels(month.bottom)).toEqual([["Nov", 0], ["Des", 64], ["Jan", 188]]);
  });

  test("only what touches the window", () => {
    const day = axisTicks({ start: "2026-01-01", end: "2028-12-31" }, "day", { left: 3200, right: 3520 });
    expect(day.bottom.length).toBeLessThanOrEqual(12);
    expect(day.bottom[0].x).toBe(3200);
    expect(day.top).toHaveLength(1);
  });
});

test("labelPlace: inside when it fits, else after the bar, before it at the right edge, never inside a milestone", () => {
  const at = (x: number, w: number, content: number, kind: BarGeom["kind"] = "range") => labelPlace({ kind, x, w }, content, 1000);
  expect(at(0, 300, 200)).toBe("inside");
  expect(at(0, 247, 200)).toBe("after"); // some of the fill must stay in sight
  expect(at(0, 248, 200)).toBe("inside");
  expect(at(0, 100, 200)).toBe("after");
  expect(at(850, 100, 200)).toBe("before");
  expect(at(100, 890, 2000)).toBe("inside"); // fits nowhere: cut off inside the long bar
  expect(at(0, 300, 200, "milestone")).toBe("after");
  expect(at(0, 300, 200, "start-only")).toBe("after");
});

describe("scheduling", () => {
  const d = (start_date: string | null, due_date: string | null) => ({ start_date, due_date });
  const range = dated(1, "2026-12-15", "2026-12-22");

  test("dragDates: move keeps the length; end before start clamps to one day; start after due clamps", () => {
    expect(dragDates(range, "move", 3)).toEqual(d("2026-12-18", "2026-12-25"));
    expect(dragDates(range, "move", -20)).toEqual(d("2026-11-25", "2026-12-02"));
    expect(dragDates(range, "end", 2)).toEqual(d("2026-12-15", "2026-12-24"));
    expect(dragDates(range, "end", -30)).toEqual(d("2026-12-15", "2026-12-15"));
    expect(dragDates(range, "start", -1)).toEqual(d("2026-12-14", "2026-12-22"));
    expect(dragDates(range, "start", 30)).toEqual(d("2026-12-22", "2026-12-22"));
  });

  test("dragDates: a milestone stays one when moved, pulling an end gives the missing date; due before start comes out in order", () => {
    const milestone = dated(1, null, "2026-12-22");
    expect(dragDates(milestone, "move", 1)).toEqual(d(null, "2026-12-23"));
    expect(dragDates(milestone, "end", -1)).toEqual(d(null, "2026-12-21"));
    expect(dragDates(milestone, "start", -2)).toEqual(d("2026-12-20", "2026-12-22"));
    const open = dated(1, "2026-12-15", null);
    expect(dragDates(open, "move", 1)).toEqual(d("2026-12-16", null));
    expect(dragDates(open, "start", -1)).toEqual(d("2026-12-14", null));
    expect(dragDates(open, "end", 4)).toEqual(d("2026-12-15", "2026-12-19"));
    const old = dated(1, "2026-12-22", "2026-12-15");
    expect(dragDates(old, "move", 1)).toEqual(d("2026-12-16", "2026-12-23"));
    expect(dragDates(old, "end", 1)).toEqual(d("2026-12-15", "2026-12-23"));
  });

  test("canEditGantt: 1023 px or coarse pointer or archived → false", () => {
    const ok = { width: 1024, finePointer: true, archived: false };
    expect(canEditGantt(ok)).toBe(true);
    expect(canEditGantt({ ...ok, width: 1023 })).toBe(false);
    expect(canEditGantt({ ...ok, finePointer: false })).toBe(false);
    expect(canEditGantt({ ...ok, archived: true })).toBe(false);
  });

  test("stretchRange: room for a bar dragged past either end, within three years; the same object when it fits", () => {
    const base = { start: "2026-12-01", end: "2027-01-19" };
    expect(stretchRange(base, d("2026-12-15", "2026-12-22"), TODAY)).toBe(base);
    expect(stretchRange(base, d("2027-01-10", "2027-01-18"), TODAY)).toEqual({ start: "2026-12-01", end: "2027-02-01" });
    expect(stretchRange(base, d(null, "2026-11-20"), TODAY)).toEqual({ start: "2026-11-13", end: "2027-01-19" });
    expect(stretchRange(base, d("2026-12-15", "2040-01-01"), TODAY)).toEqual({ start: "2026-12-01", end: "2029-11-30" });
  });

  test("datesText", () => {
    expect(datesText(d("2026-12-15", "2026-12-22"))).toBe("15–22 Des");
    expect(datesText(d(null, "2026-12-22"))).toBe("tenggat 22 Des");
    expect(datesText(d("2026-12-15", null))).toBe("mulai 15 Des");
  });
});
