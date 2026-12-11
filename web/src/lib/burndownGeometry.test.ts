import { expect, test } from "vitest";
import { archivedInCycleText, burndownGeometry, formatAmount, idealNote, niceMax, sparseLabelStep, summaryText, todayIndex, tooltipText, type Burndown, type Day } from "./burndownGeometry";

const day = (date: string, scope: number | null, remaining: number | null, ideal: number): Day => ({ date, scope, remaining, ideal });

test("burndownGeometry: null days leave the scope and remaining paths; todayX on the last non-null day", () => {
  const days = [
    day("2026-12-14", 30, 30, 30),
    day("2026-12-15", 30, 24, 20),
    day("2026-12-16", 32, 12, 10),
    day("2026-12-17", null, null, 0),
  ];
  const g = burndownGeometry(days, 300, 100);
  // yMax is the nice ceiling of the largest value (32 → 40); x spreads the 4 days over 300.
  expect(g.yMax).toBe(40);
  expect(g.ideal).toBe("M0,25L100,50L200,75L300,100");
  expect(g.scope).toBe("M0,25L100,25L200,20");
  expect(g.remaining).toBe("M0,25L100,40L200,70");
  expect(g.todayX).toBe(200);
  expect(g.points.map((p) => [p.x, p.y, p.day.date])).toEqual([
    [0, 25, "2026-12-14"],
    [100, 40, "2026-12-15"],
    [200, 70, "2026-12-16"],
    [300, 100, "2026-12-17"], // a future day sits on its ideal value
  ]);
});

test("burndownGeometry: an upcoming cycle has no today; one day sits in the middle; all zero keeps a scale", () => {
  const future = burndownGeometry([day("2026-12-14", null, null, 4), day("2026-12-15", null, null, 0)], 100, 50);
  expect(future.todayX).toBeNull();
  expect(future.scope).toBe("");
  expect(future.remaining).toBe("");
  const one = burndownGeometry([day("2026-12-14", 5, 3, 5)], 200, 100);
  expect(one.points[0].x).toBe(100);
  expect(one.todayX).toBe(100);
  const none = burndownGeometry([], 100, 100);
  expect([none.ideal, none.scope, none.remaining, none.todayX, none.points.length, none.yMax]).toEqual(["", "", "", null, 0, 4]);
  const zero = burndownGeometry([day("2026-12-14", 0, 0, 0), day("2026-12-15", 0, 0, 0)], 100, 100);
  expect(zero.yMax).toBeGreaterThan(0);
  expect(zero.remaining).toBe("M0,100L100,100");
});

test("niceMax, ticks and sparse labels", () => {
  // At most 5 gridline steps of 1, 2, 5 × 10^k; small values keep a 0–4 scale.
  expect(niceMax(0)).toEqual({ max: 4, step: 1 });
  expect(niceMax(3)).toEqual({ max: 4, step: 1 });
  expect(niceMax(7)).toEqual({ max: 8, step: 2 });
  expect(niceMax(10)).toEqual({ max: 10, step: 2 });
  expect(niceMax(12)).toEqual({ max: 15, step: 5 });
  expect(niceMax(32)).toEqual({ max: 40, step: 10 });
  expect(niceMax(130)).toEqual({ max: 150, step: 50 });
  const g = burndownGeometry([day("2026-12-14", 12, 12, 12)], 100, 100);
  expect(g.ticks).toEqual([0, 5, 10, 15]);
  // 14 days on 300 px with labels at least 36 px apart: every 2nd day; on 600 px every day.
  expect(sparseLabelStep(14, 300, 36)).toBe(2);
  expect(sparseLabelStep(14, 600, 36)).toBe(1);
  expect(sparseLabelStep(60, 300, 36)).toBe(8);
});

test("summaryText: 'Sisa 12 dari 30 poin · ideal hari ini 15'", () => {
  const b: Burndown = {
    metric: "points",
    days: [day("2026-12-14", 30, 30, 30), day("2026-12-15", 30, 12, 15), day("2026-12-16", null, null, 0)],
    current: { scope: 30, remaining: 12, done: 18 },
  };
  expect(summaryText(b, 1)).toBe("Sisa 12 dari 30 poin · ideal hari ini 15");
  expect(summaryText({ ...b, metric: "count", current: { scope: 8, remaining: 3, done: 5 } }, 1)).toBe("Sisa 3 dari 8 task · ideal hari ini 15");
  expect(summaryText({ ...b, days: [day("2026-12-14", 7, 7, 7), day("2026-12-15", 7, 7, 3.5), day("2026-12-16", 7, 7, 0)], current: { scope: 7, remaining: 7, done: 0 } }, 1)).toBe(
    "Sisa 7 dari 7 poin · ideal hari ini 3,5",
  );
  // No day of the cycle is today (ended): no ideal part.
  expect(summaryText(b, -1)).toBe("Sisa 12 dari 30 poin");
});

test("todayIndex, tooltipText and formatAmount", () => {
  const days = [day("2026-12-14", 30, 30, 30), day("2026-12-15", 30, 12, 15), day("2026-12-16", null, null, 0)];
  expect(todayIndex(days, "2026-12-15")).toBe(1);
  expect(todayIndex(days, "2026-12-20")).toBe(-1);
  // 15 Des 2026 is a Tuesday (ruling F15).
  expect(tooltipText(days[1], "points")).toBe("Sel 15 Des · sisa 12 dari 30 poin");
  expect(tooltipText(days[2], "count")).toBe("Rab 16 Des · ideal 0 task");
  expect(formatAmount(12.857)).toBe("12,9");
  expect(formatAmount(4)).toBe("4");
});

test("idealNote: only when the first day's scope is 0 and a later day has scope (tasks joined after day 1, spec §5.7 ruling)", () => {
  const b = (days: Day[]): Burndown => ({ metric: "count", days, current: { scope: 0, remaining: 0, done: 0 } });
  expect(idealNote(b([day("2026-12-07", 0, 0, 0), day("2026-12-08", 5, 5, 0), day("2026-12-09", null, null, 0)]))).toBe(
    "Garis ideal dihitung dari task yang ada di akhir hari pertama.",
  );
  expect(idealNote(b([day("2026-12-07", 4, 4, 4), day("2026-12-08", 6, 6, 0)]))).toBeNull();
  expect(idealNote(b([day("2026-12-07", 0, 0, 0), day("2026-12-08", 0, 0, 0)]))).toBeNull();
  expect(idealNote(b([]))).toBeNull();
});

test("archivedInCycleText: the tasks the burndown counts that the list cannot show (archived, spec §5.7)", () => {
  expect(archivedInCycleText(144, 122)).toBe("22 task lain di siklus ini sudah diarsipkan. Task arsip tetap dihitung di burndown.");
  expect(archivedInCycleText(122, 122)).toBeNull();
  // The list may run ahead of the burndown answer (a task just added): no note, never a negative number.
  expect(archivedInCycleText(3, 4)).toBeNull();
});
