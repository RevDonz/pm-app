// Pure drop-position maths for the board (kept apart from the dnd-kit wiring).

export const COLUMN_DROP_PREFIX = "col:";
export const columnDropId = (statusId: string) => COLUMN_DROP_PREFIX + statusId;

export interface DropTarget {
  statusId: string;
  /** Position in the target column once the dragged card is lifted out of it. */
  index: number;
}

export interface DropInput {
  activeId: string;
  /** The droppable under the pointer: a card id or `columnDropId(status)`. */
  overId: string;
  /** The dragged card's centre is below the centre of the card it is over. */
  below: boolean;
  /** Card ids per status id, in display order (all cards, including the dragged one). */
  columns: Map<string, string[]>;
  statusOf: (itemId: string) => string | undefined;
  /**
   * Over a column, the pointer is in the gap before this card index (the
   * dragged card left out; see gapIndex). Absent: below the cards, append.
   */
  gap?: number;
}

/**
 * The pointer is between cards (in the gap, not on a card): the drop index is
 * the number of cards whose centre lies above it, which is the gap between the
 * two closest card centres. Above the first card (the caller only asks inside
 * the card list, so: the band at its top, or the spot the lifted first card
 * left) that is 0. Null below the last card or with no cards: those drops
 * keep appending.
 */
export function gapIndex(rects: { top: number; height: number }[], y: number): number | null {
  if (rects.length === 0) return null;
  const bottom = Math.max(...rects.map((r) => r.top + r.height));
  if (y > bottom) return null;
  return rects.filter((r) => r.top + r.height / 2 < y).length;
}

export function dropTarget({ activeId, overId, below, columns, statusOf, gap }: DropInput): DropTarget | null {
  const from = statusOf(activeId);
  if (from === undefined) return null;
  const without = (statusId: string) => (columns.get(statusId) ?? []).filter((id) => id !== activeId);

  if (overId.startsWith(COLUMN_DROP_PREFIX)) {
    const statusId = overId.slice(COLUMN_DROP_PREFIX.length);
    if (!columns.has(statusId)) return null;
    const end = without(statusId).length;
    return { statusId, index: gap === undefined ? end : Math.max(0, Math.min(gap, end)) };
  }
  const statusId = statusOf(overId);
  if (statusId === undefined) return null;
  if (overId === activeId) return { statusId, index: (columns.get(statusId) ?? []).indexOf(activeId) };

  const list = without(statusId);
  const at = list.indexOf(overId);
  if (statusId === from) {
    // Same column: arrayMove semantics. Going down lands after the card, going up before it.
    const own = columns.get(statusId) ?? [];
    return { statusId, index: own.indexOf(activeId) < own.indexOf(overId) ? at + 1 : at };
  }
  return { statusId, index: below ? at + 1 : at };
}
