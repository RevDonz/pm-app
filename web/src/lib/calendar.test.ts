import { expect, test } from "vitest";
import { agendaDays, calMonthOf, chipsByDay, dayCellLabel, isOverdue, monthGrid, monthOf, monthTitle, moveDuePatch, sameDayIn, shiftMonth } from "./calendar";
import type { Item, StatusCategory } from "./types";
import { todayWIB } from "./wib";

const TODAY = "2026-12-12";
const params = (q: string) => new URLSearchParams(q);

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "unstarted", priority: "none",
    sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
/** The status id is the category here. */
const categoryOf = (it: Item) => it.status_id as StatusCategory;
const keys = (list: Item[] | undefined) => list?.map((i) => i.number);

test("monthGrid('2026-12') starts Mon 2026-11-30 and has 42 days", () => {
  const days = monthGrid("2026-12");
  expect(days).toHaveLength(42);
  expect(days[0]).toBe("2026-11-30");
  expect(days[41]).toBe("2027-01-10");
  expect(new Set(days).size).toBe(42);
  // A month that begins on a Monday begins the grid; one on a Sunday has six days before it.
  expect(monthGrid("2026-06")[0]).toBe("2026-06-01");
  expect(monthGrid("2026-11")[0]).toBe("2026-10-26");
  expect(monthGrid("2028-02")).toContain("2028-02-29");
});

test("calMonthOf: missing or 'abc' → today's month; '2027-02' kept", () => {
  expect(calMonthOf(params(""), TODAY)).toBe("2026-12");
  for (const bad of ["abc", "", "2027-13", "2027-00", "2027-2", "2027-02-01", "0001-01", "9999-12", " 2027-02"]) expect(calMonthOf(params(`cal=${encodeURIComponent(bad)}`), TODAY)).toBe("2026-12");
  expect(calMonthOf(params("view=calendar&cal=2027-02"), TODAY)).toBe("2027-02");
});

test("WIB: todayWIB(Date.parse('2026-12-31T18:30:00Z')) month is 2027-01", () => {
  expect(calMonthOf(params(""), todayWIB(Date.parse("2026-12-31T18:30:00Z")))).toBe("2027-01");
});

test("shiftMonth, monthTitle, monthOf, sameDayIn", () => {
  expect(shiftMonth("2026-12", 1)).toBe("2027-01");
  expect(shiftMonth("2026-01", -1)).toBe("2025-12");
  expect(shiftMonth("2026-12", -24)).toBe("2024-12");
  expect(monthTitle("2026-12")).toBe("Desember 2026");
  expect(monthTitle("2027-02")).toBe("Februari 2027");
  expect(monthOf("2026-12-22")).toBe("2026-12");
  expect(sameDayIn("2026-12-22", "2027-01")).toBe("2027-01-22");
  expect(sameDayIn("2026-12-31", "2027-02")).toBe("2027-02-28");
  expect(sameDayIn("2024-01-31", "2024-02")).toBe("2024-02-29");
});

test("chipsByDay places by due date only; start date ignored; order R18", () => {
  const days = monthGrid("2026-12");
  const list = [
    item(1, { due_date: "2026-12-22", status_id: "done", priority: "urgent" }),
    item(2, { due_date: "2026-12-22", priority: "low" }),
    item(9, { due_date: "2026-12-22", priority: "urgent", status_id: "review" }),
    item(4, { due_date: "2026-12-22", priority: "urgent" }),
    item(5, { due_date: "2026-12-22", status_id: "cancelled", priority: "urgent" }),
    item(6, { due_date: "2026-12-22", status_id: "awaiting_confirmation", priority: "high" }),
    item(7, { start_date: "2026-12-01", due_date: "2026-12-20" }),
    item(8, { start_date: "2026-12-15" }), // no due date
    item(10, { due_date: "2027-01-10" }), // the grid's last day
    item(11, { due_date: "2027-01-11" }), // after it
  ];
  const by = chipsByDay(list, days, categoryOf);
  // Open first, Mendesak first, then the number; closed work after it in the same order.
  expect(keys(by.get("2026-12-22"))).toEqual([4, 9, 6, 2, 1, 5]);
  expect(keys(by.get("2026-12-20"))).toEqual([7]);
  expect(keys(by.get("2027-01-10"))).toEqual([10]);
  expect([...by.keys()].sort()).toEqual(["2026-12-20", "2026-12-22", "2027-01-10"]);
});

test("a task still being created sorts after its equals, where its number will put it", () => {
  const list = [item(0, { id: "tmp-1", due_date: "2026-12-22" }), item(7, { due_date: "2026-12-22" }), item(5, { due_date: "2026-12-22" }), item(8, { due_date: "2026-12-22", status_id: "done" })];
  expect(keys(chipsByDay(list, ["2026-12-22"], categoryOf).get("2026-12-22"))).toEqual([5, 7, 0, 8]);
});

test("isOverdue: due before today and not closed (as the Terlambat filter)", () => {
  const late = item(1, { due_date: "2026-12-11" });
  expect(isOverdue(late, TODAY, "started")).toBe(true);
  expect(isOverdue(late, TODAY, "awaiting_confirmation")).toBe(true);
  expect(isOverdue(late, TODAY, "done")).toBe(false);
  expect(isOverdue(late, TODAY, "cancelled")).toBe(false);
  expect(isOverdue(item(1, { due_date: TODAY }), TODAY, "started")).toBe(false);
  expect(isOverdue(item(1), TODAY, "started")).toBe(false);
});

test("dayCellLabel('2026-12-22', 3) === 'Sel, 22 Des, 3 task'", () => {
  expect(dayCellLabel("2026-12-22", 3)).toBe("Sel, 22 Des, 3 task");
  expect(dayCellLabel("2026-12-22", 0)).toBe("Sel, 22 Des, 0 task");
});

test("agendaDays: the month's days that have tasks, in order", () => {
  const list = [
    item(1, { due_date: "2026-12-22" }),
    item(2, { due_date: "2026-12-03" }),
    item(3, { due_date: "2026-11-30" }), // in the grid, not in the month
    item(4, { due_date: "2026-12-22", priority: "high" }),
  ];
  expect(agendaDays(list, "2026-12", categoryOf).map((d) => [d.date, keys(d.items)])).toEqual([
    ["2026-12-03", [2]],
    ["2026-12-22", [4, 1]],
  ]);
});

test("moveDuePatch: due 22→18 with start 20 → start 16 (delta kept), shiftedStart '2026-12-16'", () => {
  const it = item(1, { start_date: "2026-12-20", due_date: "2026-12-22" });
  expect(moveDuePatch(it, "2026-12-18")).toEqual({ body: { due_date: "2026-12-18", start_date: "2026-12-16" }, shiftedStart: "2026-12-16" });
  // Across a year, and a task of one day.
  expect(moveDuePatch(item(1, { start_date: "2027-01-01", due_date: "2027-01-01" }), "2026-12-30").shiftedStart).toBe("2026-12-30");
});

test("moveDuePatch: due moved later → start untouched; cleared due → start kept", () => {
  const it = item(1, { start_date: "2026-12-20", due_date: "2026-12-22" });
  expect(moveDuePatch(it, "2026-12-28")).toEqual({ body: { due_date: "2026-12-28" }, shiftedStart: null });
  expect(moveDuePatch(it, "2026-12-20")).toEqual({ body: { due_date: "2026-12-20" }, shiftedStart: null }); // earlier, not before the start
  expect(moveDuePatch(it, null)).toEqual({ body: { due_date: null }, shiftedStart: null });
  expect(moveDuePatch(item(2, { due_date: "2026-12-22" }), "2026-12-01")).toEqual({ body: { due_date: "2026-12-01" }, shiftedStart: null });
});

test("moveDuePatch: no old due, start 20, new due 18 → start 18 (R19)", () => {
  expect(moveDuePatch(item(1, { start_date: "2026-12-20" }), "2026-12-18")).toEqual({ body: { due_date: "2026-12-18", start_date: "2026-12-18" }, shiftedStart: "2026-12-18" });
});
