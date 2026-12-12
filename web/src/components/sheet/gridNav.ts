// Moving around the Tabel (ARIA grid pattern, spec §5.2) and choosing which rows are mounted. Pure.

export const GRID_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"] as const;
export type GridKey = (typeof GRID_KEYS)[number];

export const isGridKey = (key: string): key is GridKey => (GRID_KEYS as readonly string[]).includes(key);

export interface GridPos {
  row: number;
  col: number;
}

/** The cell a key leads to, kept inside the table. Row 0 is the header (its sort buttons are cells of the grid too). */
export function gridMove(pos: GridPos, key: GridKey, o: { rows: number; cols: number; ctrl: boolean }): GridPos {
  const lastRow = Math.max(0, o.rows - 1);
  const lastCol = Math.max(0, o.cols - 1);
  switch (key) {
    case "ArrowUp":
      return { row: Math.max(0, pos.row - 1), col: pos.col };
    case "ArrowDown":
      return { row: Math.min(lastRow, pos.row + 1), col: pos.col };
    case "ArrowLeft":
      return { row: pos.row, col: Math.max(0, pos.col - 1) };
    case "ArrowRight":
      return { row: pos.row, col: Math.min(lastCol, pos.col + 1) };
    case "Home":
      return { row: o.ctrl ? 0 : pos.row, col: 0 };
    case "End":
      return { row: o.ctrl ? lastRow : pos.row, col: lastCol };
  }
}

/** With the header, never more than 60 rows in the DOM (unless the window itself shows more). */
export const MAX_BODY_ROWS = 59;

/**
 * The rows to mount: what is on screen, up to `overscan` more on either side (less on a very tall window) and
 * `pinned`, the row holding the grid's tab stop. Unmounting that one when it scrolls away would drop the
 * focus to <body>, and Tab would not find its way back to the last cell.
 */
export function sheetRange(range: { startIndex: number; endIndex: number; overscan: number; count: number }, pinned: number | null): number[] {
  const { startIndex, endIndex, count } = range;
  const spare = Math.floor((MAX_BODY_ROWS - 1 - (endIndex - startIndex + 1)) / 2);
  const overscan = Math.max(0, Math.min(range.overscan, spare));
  const first = Math.max(0, startIndex - overscan);
  const last = Math.min(count - 1, endIndex + overscan);
  const out: number[] = [];
  for (let i = first; i <= last; i++) out.push(i);
  if (pinned === null || pinned < 0 || pinned >= count) return out;
  if (pinned < first) return [pinned, ...out];
  if (pinned > last) return [...out, pinned];
  return out;
}
