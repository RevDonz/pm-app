// Progress (owner's definition): done tasks of all tasks, as of now. Cancelled, intake and deleted tasks are
// not counted; archived done tasks are. The api counts; this only says it.

import { formatNumber } from "./number";

/** The whole percent; 100 only when everything is done. null without tasks. */
export function progressPercent(done: number, total: number): number | null {
  if (!(total > 0)) return null;
  return done >= total ? 100 : Math.min(99, Math.round((done / total) * 100));
}

/** "68% · 34 dari 50 task"; "Belum ada task" without tasks (never "0%" of nothing). */
export function progressText(done: number, total: number): string {
  const percent = progressPercent(done, total);
  return percent === null ? "Belum ada task" : `${percent}% · ${formatNumber(done)} dari ${formatNumber(total)} task`;
}
