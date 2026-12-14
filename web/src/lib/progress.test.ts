import { expect, test } from "vitest";
import { progressPercent, progressText } from "./progress";

test("progressText: '68% · 34 dari 50 task'; no task is 'Belum ada task', never 0% or NaN", () => {
  expect(progressText(34, 50)).toBe("68% · 34 dari 50 task");
  expect(progressText(1100, 1250)).toBe("88% · 1.100 dari 1.250 task");
  expect(progressText(0, 3)).toBe("0% · 0 dari 3 task");
  expect(progressText(0, 0)).toBe("Belum ada task");
  expect(progressPercent(0, 0)).toBeNull();
});

test("100% only when everything is done", () => {
  expect(progressPercent(199, 200)).toBe(99);
  expect(progressPercent(1999, 2000)).toBe(99);
  expect(progressPercent(200, 200)).toBe(100);
  expect(progressPercent(2, 3)).toBe(67);
});
