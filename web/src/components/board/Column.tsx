"use client";

import { useDroppable } from "@dnd-kit/core";
import { SortableContext, type SortingStrategy } from "@dnd-kit/sortable";
import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, useEffect, useRef, type ReactNode } from "react";
import { canQuickAdd, categoryEmoji, columnPage, isCappedCategory } from "@/lib/board";
import { columnDropId } from "@/lib/dnd";
import type { CardMeta } from "@/lib/subtasks";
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
  /** The cards rendered (a long Done/Dibatalkan column shows its latest ones only). */
  items: Item[];
  /** Cards in the column, shown or not (the header count). */
  total: number;
  /** Cards not rendered; > 0 shows "Tampilkan N lainnya" (an open column also adds a page when it is scrolled to its end). */
  hidden: number;
  onShowMore: (statusId: string) => void;
  members: Member[];
  memberMap: Map<string, Member>;
  now: number;
  hrefFor: (item: Item) => string;
  /** See Card's onOpen. */
  onOpen?: (item: Item) => void;
  onQuickAdd: (text: string, statusId: string) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** An archived project: no quick add. */
  readOnly?: boolean;
  /** Called with this column's quick-add input (null on unmount). */
  quickAddRef?: (statusId: string, el: HTMLInputElement | null) => void;
  collapsed?: boolean;
  /** Collapsible columns (Dibatalkan on desktop) get a toggle in the header. */
  onToggle?: (statusId: string) => void;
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
  /** Shown under the quick add (a task just created here that the filter hides). */
  notice?: ReactNode;
  /** Per-card meta (Diblokir, sub-tasks, parent) by item id. */
  meta?: ReadonlyMap<string, CardMeta>;
}

/** Memoised: during a drag only the columns whose drop position changes re-render (Board passes stable props). */
export const Column = memo(function Column({
  status,
  items,
  total,
  hidden,
  onShowMore,
  members,
  memberMap,
  now,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  readOnly = false,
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
  notice,
  meta,
}: ColumnProps) {
  const headingId = `col-${status.id}`;
  const { setNodeRef } = useDroppable({ id: columnDropId(status.id) });
  // An open column scrolled near its end shows its next page by itself (Done/Dibatalkan keep the button only:
  // their hidden cards are the oldest, not the next ones down). On a desktop the cards scroll inside the column;
  // on a phone the page scrolls, so there the viewport is the root.
  const scroller = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const autoMore = hidden > 0 && !collapsed && !isCappedCategory(status.category);
  useEffect(() => {
    const el = more.current;
    if (!autoMore || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onShowMore(status.id);
      },
      { root: fullWidth ? null : scroller.current, rootMargin: "0px 0px 400px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [autoMore, fullWidth, onShowMore, status.id, items.length]);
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
        onOpen={onOpen}
        now={now}
        statuses={statuses}
        onMoveTo={onMoveTo}
        locked={locked || pending.has(it.id)}
        meta={meta?.get(it.id)}
      />,
    ];
  });
  const title = (
    <>
      <span aria-hidden>{categoryEmoji(status.category)}</span>
      <span title={status.name} className="min-w-0 flex-1 truncate text-left">{status.name}</span>
      <span role="img" aria-label={`${total} task`} className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">
        {total}
      </span>
    </>
  );

  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-testid={`column:${status.name}`}
      data-quick-add-host=""
      data-drop-over={dropIndex !== null || undefined}
      className={cn(
        "flex flex-col gap-2 rounded-card border bg-bg/60 p-2 transition-colors duration-150 ease-out",
        dropIndex !== null ? "border-accent bg-accent/5" : "border-border",
        // One width for every column: wide enough for readable titles and the longest default status name ("Menunggu Konfirmasi").
        fullWidth ? "w-full" : "max-h-full w-72 shrink-0",
      )}
    >
      <h3 id={headingId} className="text-lg font-bold">
        {onToggle ? (
          <button
            type="button"
            onClick={() => onToggle(status.id)}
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
          {!readOnly && canQuickAdd(status.category) && (
            <QuickAdd
              label={`Tambah task di ${status.name}`}
              members={members}
              disabled={quickAddDisabled}
              inputRef={quickAddRef && ((el) => quickAddRef(status.id, el))}
              onSubmit={(text) => onQuickAdd(text, status.id)}
            />
          )}
          {notice}
          <div ref={scroller} data-card-scroller className="-mx-1 flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-y-contain px-1 pb-1 [scrollbar-color:var(--border-strong)_transparent] [scrollbar-width:thin]">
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
            {hidden > 0 && (
              <button
                ref={more}
                type="button"
                aria-label={`Tampilkan ${Math.min(hidden, columnPage(status.category))} lainnya di ${status.name}`}
                onClick={() => onShowMore(status.id)}
                className="min-h-11 rounded-control border border-dashed border-border px-3 text-sm font-semibold text-muted hover:border-border-strong hover:text-text md:min-h-9"
              >
                Tampilkan {Math.min(hidden, columnPage(status.category))} lainnya
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
});
