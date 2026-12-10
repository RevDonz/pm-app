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

function DropLine() {
  return <li aria-hidden className="-my-1 h-1 rounded-chip bg-accent" />;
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
  fullWidth,
}: ColumnProps) {
  const headingId = `col-${status.id}`;
  const { setNodeRef } = useDroppable({ id: columnDropId(status.id) });
  // The dragged card stays in the list (dimmed); drop positions count the others only.
  let shown = 0;
  const cards = items.flatMap((it) => {
    const line = dropIndex !== null && it.id !== activeId && shown === dropIndex ? [<DropLine key={`line-${it.id}`} />] : [];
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
      <span className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">
        {items.length}
        <span className="sr-only"> task</span>
      </span>
    </>
  );

  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-drop-over={dropIndex !== null || undefined}
      className={cn(
        "flex flex-col gap-2 rounded-card border bg-bg/60 p-2 transition-colors duration-150 ease-out",
        dropIndex !== null ? "border-accent bg-accent/5" : "border-border",
        fullWidth ? "w-full" : cn("shrink-0", collapsed ? "w-56" : "w-72"),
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
            <ul className="flex flex-col gap-2">
              {dropIndex !== null && <DropLine />}
              {dropIndex === null && (
                <li className="rounded-card border border-dashed border-border px-3 py-6 text-center text-sm text-muted">Belum ada task</li>
              )}
            </ul>
          ) : (
            <SortableContext items={items.filter((i) => !isTempItem(i)).map((i) => i.id)} strategy={noShift}>
              <ul className="flex flex-col gap-2">
                {cards}
                {dropIndex !== null && dropIndex >= shown && <DropLine />}
              </ul>
            </SortableContext>
          )}
        </>
      )}
    </section>
  );
}
