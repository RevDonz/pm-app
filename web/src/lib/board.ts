// Pure helpers for the board and list views.

import { compareInstant } from "./instant";
import type { Item, Priority, Status, StatusCategory } from "./types";

const EMOJI: Record<StatusCategory, string> = {
  backlog: "📥",
  unstarted: "📋",
  started: "🚀",
  review: "👀",
  awaiting_confirmation: "⏳",
  done: "✅",
  cancelled: "🚫",
};

export function categoryEmoji(c: StatusCategory): string {
  return EMOJI[c];
}

/** The server rejects new items in these columns (Task 10). */
export function canQuickAdd(c: StatusCategory): boolean {
  return c !== "awaiting_confirmation" && c !== "done" && c !== "cancelled";
}

/** Card order inside a column: sort_key, then id, by code unit like Postgres COLLATE "C". */
export function compareItems(a: Pick<Item, "id" | "sort_key">, b: Pick<Item, "id" | "sort_key">): number {
  if (a.sort_key !== b.sort_key) return a.sort_key < b.sort_key ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Cards a Done or Dibatalkan column renders at first, and per "Tampilkan N lainnya". */
export const CAPPED_COLUMN_PAGE = 50;

/**
 * Cards an open column (every other category) renders at first, and per page
 * as it is scrolled or "Tampilkan N lainnya" is pressed. A board with hundreds
 * of open cards mounted every one of them, and each filter change mounted or
 * unmounted hundreds (Fase 1.1 Reality Checker: 720 open cards, 0.5–0.6 s to
 * clear a filter); a page keeps that work bounded by the page, not the board.
 */
export const OPEN_COLUMN_PAGE = 15;

/** Columns that grow without bound (finished work); only their latest cards are rendered. */
export const isCappedCategory = (c: StatusCategory) => c === "done" || c === "cancelled";

/** The page size of a column: its first render and each "Tampilkan N lainnya". */
export const columnPage = (c: StatusCategory) => (isCappedCategory(c) ? CAPPED_COLUMN_PAGE : OPEN_COLUMN_PAGE);

/**
 * The cards a column renders, at most `limit`, the rest behind "Tampilkan N
 * lainnya":
 * - a Done or Dibatalkan column shows its `limit` most recently updated cards
 *   (updated_at as an instant, then id, newest first; the api and the
 *   optimistic stamp may write different zones), still in column (sort_key)
 *   order: a long-lived board keeps hundreds of finished cards;
 * - an open column shows its first `limit` cards (the top of the column, a
 *   prefix: a drop index among them is the same index in the whole column),
 *   plus any `pinned` card further down (one the user just put there), in
 *   column order.
 */
export function visibleCards<T extends Pick<Item, "id" | "updated_at">>(
  column: T[],
  category: StatusCategory,
  limit: number,
  pinned?: (card: T) => boolean,
): { shown: T[]; hidden: number } {
  if (column.length <= limit) return { shown: column, hidden: 0 };
  if (!isCappedCategory(category)) {
    const shown = pinned ? column.filter((c, i) => i < limit || pinned(c)) : column.slice(0, limit);
    return { shown, hidden: column.length - shown.length };
  }
  const latest = [...column]
    .sort((a, b) => compareInstant(b.updated_at, a.updated_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .slice(0, limit);
  const keep = new Set(latest.map((c) => c.id));
  return { shown: column.filter((c) => keep.has(c.id)), hidden: column.length - limit };
}

/**
 * Maps a drop index among the shown cards of a column to the index useMoveItem
 * expects (in the whole column, both without the dragged card): right before
 * the shown card it lands in front of, or null (the end) after the last one.
 */
export function fullIndex(shownWithout: string[], fullWithout: string[], index: number): number | null {
  const before = shownWithout[index];
  if (before === undefined) return null;
  const at = fullWithout.indexOf(before);
  return at < 0 ? null : at;
}

/**
 * The drop index for an open column (its first cards, plus pinned ones further
 * down): right before the shown card the drop lands in front of, and past the
 * last shown card right after it (not the far end of the column, where hidden
 * cards may follow). With only the first cards shown this is the same index.
 */
export function openColumnIndex(shownWithout: string[], fullWithout: string[], index: number): number {
  const before = shownWithout[index];
  if (before !== undefined) {
    const at = fullWithout.indexOf(before);
    if (at >= 0) return at;
  }
  const last = shownWithout[Math.min(index, shownWithout.length) - 1];
  return last === undefined ? 0 : fullWithout.indexOf(last) + 1;
}

export function sortedStatuses(statuses: Status[]): Status[] {
  return [...statuses].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
}

const DAY_MS = 86_400_000;

/** `now` comes from a clock that is up to a minute old, so a fresh 7-day round must not read 8. */
const DAYS_LEFT_GRACE_MS = 2 * 60_000;

/** Whole days left in a confirmation window, rounded up, never below 0 (1 while anything is left). */
export function daysLeft(expiresAt: string, now: number): number {
  const left = Date.parse(expiresAt) - now;
  if (left <= 0) return 0;
  return Math.max(1, Math.ceil((left - DAYS_LEFT_GRACE_MS) / DAY_MS));
}

export interface EmailStatus {
  label: string;
  tone: "neutral" | "danger";
}

/** Requester email outbox status as shown on the card. */
export function emailStatus(status: string | undefined | null): EmailStatus | null {
  switch (status) {
    case "sent":
      return { label: "terkirim", tone: "neutral" };
    case "failed":
      return { label: "gagal", tone: "danger" };
    case "queued":
    case "sending":
      return { label: "mengirim…", tone: "neutral" };
    default:
      return null;
  }
}

const dueFormat = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Jakarta",
});

/** "10 Des 2026" for a YYYY-MM-DD due date (or an RFC 3339 instant), in Asia/Jakarta. */
export function formatDueDate(due: string | null | undefined): string {
  if (!due) return "";
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T12:00:00Z` : due; // noon UTC is the same day in Jakarta
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : dueFormat.format(d);
}

/** Item type names (Task / Bug / Fitur), their glyphs, and the two together as cards and chips show them. */
export const TYPE_NAME = { task: "Task", bug: "Bug", feature: "Fitur" } as const;
export const TYPE_GLYPH = { task: "", bug: "🐞", feature: "✨" } as const;
export const TYPE_LABEL = { task: TYPE_NAME.task, bug: `${TYPE_GLYPH.bug} ${TYPE_NAME.bug}`, feature: `${TYPE_GLYPH.feature} ${TYPE_NAME.feature}` } as const;
export const PRIORITY_LABEL: Record<Priority, string> = {
  none: "Tidak ada",
  low: "Rendah",
  medium: "Sedang",
  high: "Tinggi",
  urgent: "Mendesak",
};
export const PRIORITY_RANK: Record<Priority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };
