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
}

export function dropTarget({ activeId, overId, below, columns, statusOf }: DropInput): DropTarget | null {
  const from = statusOf(activeId);
  if (from === undefined) return null;
  const without = (statusId: string) => (columns.get(statusId) ?? []).filter((id) => id !== activeId);

  if (overId.startsWith(COLUMN_DROP_PREFIX)) {
    const statusId = overId.slice(COLUMN_DROP_PREFIX.length);
    return columns.has(statusId) ? { statusId, index: without(statusId).length } : null;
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
