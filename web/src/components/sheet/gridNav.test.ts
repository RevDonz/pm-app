import { expect, test } from "vitest";
import { gridMove, MAX_BODY_ROWS, sheetRange } from "./gridNav";

const o = { rows: 10, cols: 4, ctrl: false };

test("gridMove: arrows clamp; Home/End in the row; Ctrl+Home/End corners", () => {
  expect(gridMove({ row: 3, col: 2 }, "ArrowUp", o)).toEqual({ row: 2, col: 2 });
  expect(gridMove({ row: 3, col: 2 }, "ArrowDown", o)).toEqual({ row: 4, col: 2 });
  expect(gridMove({ row: 3, col: 2 }, "ArrowLeft", o)).toEqual({ row: 3, col: 1 });
  expect(gridMove({ row: 3, col: 2 }, "ArrowRight", o)).toEqual({ row: 3, col: 3 });
  expect(gridMove({ row: 0, col: 0 }, "ArrowUp", o)).toEqual({ row: 0, col: 0 });
  expect(gridMove({ row: 0, col: 0 }, "ArrowLeft", o)).toEqual({ row: 0, col: 0 });
  expect(gridMove({ row: 9, col: 3 }, "ArrowDown", o)).toEqual({ row: 9, col: 3 });
  expect(gridMove({ row: 9, col: 3 }, "ArrowRight", o)).toEqual({ row: 9, col: 3 });
  expect(gridMove({ row: 5, col: 2 }, "Home", o)).toEqual({ row: 5, col: 0 });
  expect(gridMove({ row: 5, col: 2 }, "End", o)).toEqual({ row: 5, col: 3 });
  expect(gridMove({ row: 5, col: 2 }, "Home", { ...o, ctrl: true })).toEqual({ row: 0, col: 0 });
  expect(gridMove({ row: 5, col: 2 }, "End", { ...o, ctrl: true })).toEqual({ row: 9, col: 3 });
});

test("sheetRange: 10 rows of overscan, fewer on a tall screen, the focused row always among them", () => {
  const range = (startIndex: number, endIndex: number, pinned: number | null, count = 1200) => sheetRange({ startIndex, endIndex, overscan: 10, count }, pinned);
  const ordinary = range(100, 120, null);
  expect([ordinary[0], ordinary.at(-1), ordinary.length]).toEqual([90, 130, 41]);
  expect(range(0, 20, 3).length).toBe(31);
  // The focused row far above or below keeps its place in the order.
  expect(range(100, 120, 2)[0]).toBe(2);
  expect(range(100, 120, 900).at(-1)).toBe(900);
  expect(range(100, 120, 900).length).toBe(42);
  // A row that no longer exists is not asked for.
  expect(range(0, 4, 7, 5)).toEqual([0, 1, 2, 3, 4]);
  // A 4K window: the overscan gives way first, what is on screen never does.
  expect(range(100, 145, 2).length).toBeLessThanOrEqual(MAX_BODY_ROWS);
  expect(range(100, 180, null).length).toBe(81);
});
