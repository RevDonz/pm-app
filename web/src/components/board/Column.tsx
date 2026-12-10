"use client";

import { useDroppable } from "@dnd-kit/core";
import { SortableContext, type SortingStrategy } from "@dnd-kit/sortable";
import { ChevronDown, ChevronRight } from "lucide-react";
import { canQuickAdd, categoryEmoji } from "@/lib/board";
import { columnDropId } from "@/lib/dnd";
import type { Item, Member, Status } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { Card } from "./Card";
import { QuickAdd } from "./QuickAdd";
import { isTempItem } from "./useCreateItem";

// Cards do not shuffle while dragging: a line marks the drop position instead.
const noShift: SortingStrategy = () => null;

/** Where the dragged card will land: a dashed ghost as tall as the card. */
function DropGhost({ height }: { height: number }) {
  return <li aria-hidden style={{ height }} className="rounded-card border-2 border-dashed border-accent bg-accent/10" />;
}

export interface ColumnProps {
  status: Status;
  items: Item[];
  members: Member[];
  memberMap: Map<string, Member>;
  now: number;
  hrefFor: (item: Item) => string;
  onQuickAdd: (text: string, statusId: string) => Promise<string | null>;
  quickAddDisabled: boolean;
  quickAddRef?: (el: HTMLInputElement | null) => void;
  collapsed?: boolean;
  onToggle?: () => void;
  /** Statuses in board order, for each card's "Pindahkan ke…" menu. */
  statuses: Status[];
  onMoveTo: (item: Item, status: Status) => void;
  /** A resync is running: no dragging. */
  locked: boolean;
  /** Cards with a move in flight. */
  pending: ReadonlySet<string>;
  /** The card being dragged, if any. */
  activeId: string | null;
  /** Where the dragged card would land in this column (index without the dragged card), or null. */
  dropIndex: number | null;
  /** Height of the dragged card, for the drop ghost. */
  ghostHeight: number;
  /** Mobile: fill the width instead of the fixed column width. */
  fullWidth?: boolean;
}

export function Column({
  status,
  items,
  members,
  memberMap,
  now,
  hrefFor,
  onQuickAdd,
  quickAddDisabled,
  quickAddRef,
  collapsed,
  onToggle,
  statuses,
  onMoveTo,
  locked,
  pending,
  activeId,
  dropIndex,
  ghostHeight,
  fullWidth,
}: ColumnProps) {
  const headingId = `col-${status.id}`;
  const { setNodeRef } = useDroppable({ id: columnDropId(status.id) });
  // The dragged card stays in the list (dimmed); drop positions count the others only.
  let shown = 0;
  const cards = items.flatMap((it) => {
    const line = dropIndex !== null && it.id !== activeId && shown === dropIndex ? [<DropGhost key={`ghost-${it.id}`} height={ghostHeight} />] : [];
    if (it.id !== activeId) shown++;
    return [
      ...line,
      <Card
        key={it.id}
        item={it}
        category={status.category}
        members={memberMap}
        href={hrefFor(it)}
        now={now}
        statuses={statuses}
        onMoveTo={onMoveTo}
        locked={locked || pending.has(it.id)}
      />,
    ];
  });
  const title = (
    <>
      <span aria-hidden>{categoryEmoji(status.category)}</span>
      <span className="min-w-0 flex-1 truncate text-left">{status.name}</span>
      <span role="img" aria-label={`${items.length} task`} className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">
        {items.length}
      </span>
    </>
  );

  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-testid={`column:${status.name}`}
      data-drop-over={dropIndex !== null || undefined}
      className={cn(
        "flex flex-col gap-2 rounded-card border bg-bg/60 p-2 transition-colors duration-150 ease-out",
        dropIndex !== null ? "border-accent bg-accent/5" : "border-border",
        // Narrow columns so more fit on a laptop; an empty one is slimmer still and opens up under a drag.
        fullWidth ? "w-full" : cn("shrink-0", collapsed || (items.length === 0 && dropIndex === null) ? "w-44" : "w-52"),
      )}
    >
      <h3 id={headingId} className="text-lg font-bold">
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={!collapsed}
            className="flex min-h-11 w-full items-center gap-2 rounded-control px-2 hover:bg-bg md:min-h-9"
          >
            {collapsed ? <ChevronRight aria-hidden className="size-4 text-muted" /> : <ChevronDown aria-hidden className="size-4 text-muted" />}
            {title}
          </button>
        ) : (
          <span className="flex min-h-9 items-center gap-2 px-2">{title}</span>
        )}
      </h3>
      {!collapsed && (
        <>
          {canQuickAdd(status.category) && (
            <QuickAdd
              label={`Tambah task di ${status.name}`}
              members={members}
              disabled={quickAddDisabled}
              inputRef={quickAddRef}
              onSubmit={(text) => onQuickAdd(text, status.id)}
            />
          )}
          {items.length === 0 ? (
            <ul className="mt-1 flex flex-col gap-2">
              {dropIndex !== null ? (
                <DropGhost height={ghostHeight} />
              ) : (
                <li aria-hidden className="h-10 rounded-card border border-dashed border-border" />
              )}
            </ul>
          ) : (
            <SortableContext items={items.filter((i) => !isTempItem(i)).map((i) => i.id)} strategy={noShift}>
              <ul className="mt-1 flex flex-col gap-2">
                {cards}
                {dropIndex !== null && dropIndex >= shown && <DropGhost height={ghostHeight} />}
              </ul>
            </SortableContext>
          )}
        </>
      )}
    </section>
  );
}
