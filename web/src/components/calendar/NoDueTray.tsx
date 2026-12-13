"use client";

import { useDroppable } from "@dnd-kit/core";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { CalendarOff, Search } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { compareInDay } from "@/lib/calendar";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { CalendarChip } from "./CalendarChip";
import { MAX_NO_DUE, noDueEmptyText, type NoDueListProps } from "./NoDueList";
import { TRAY, TRAY_BUTTON } from "./useCalendarDnd";

export const noDueTitle = (n: number) => `Tanpa tenggat (${n})`;
const TRAY_ID = "calendar-no-due-tray";

/** Below 1280 px: opens the tray beside the grid. While it is closed a chip can be dropped on the button itself. */
export function TrayButton({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const { setNodeRef, isOver } = useDroppable({ id: TRAY_BUTTON, disabled: open });
  return (
    <Button
      ref={setNodeRef}
      variant="secondary"
      data-tray-button=""
      aria-expanded={open}
      aria-controls={open ? TRAY_ID : undefined}
      onClick={onToggle}
      className={cn("shrink-0 px-3! max-lg:px-2! aria-expanded:border-accent", isOver && "border-accent! bg-accent/15!")}
    >
      <CalendarOff aria-hidden className="size-4 text-muted max-lg:hidden" />
      {noDueTitle(count)}
    </Button>
  );
}

export interface NoDueTrayProps extends NoDueListProps {
  /** Below 1280 px: Esc inside closes it. */
  onClose?: () => void;
  /** The task being dragged: its row stays mounted while the list scrolls. */
  draggedId: string | null;
}

/**
 * "Tanpa tenggat" beside the month grid (spec §5.3): the filtered tasks without a due date, to drag onto a day
 * or to date from their ⋯ menu; a chip dropped here loses its due date. Not a modal: the grid beside it stays
 * in use. The rows are virtualised.
 */
export function NoDueTray({ items, categoryOf, hrefFor, onOpen, filtered, onClose, draggedId }: NoDueTrayProps) {
  const { setNodeRef, isOver } = useDroppable({ id: TRAY });
  const touch = useMediaQuery("(hover: none)");
  const [query, setQuery] = useState("");
  const sorted = useMemo(() => [...items].sort(compareInDay(categoryOf)), [items, categoryOf]);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? sorted.filter((it) => `${it.key} ${it.title}`.toLowerCase().includes(q)) : sorted;
  }, [sorted, query]);
  const rows = found.length > MAX_NO_DUE ? found.slice(0, MAX_NO_DUE) : found;

  const scroller = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const keep = useMemo(() => rows.flatMap((it, i) => (it.id === focusedId || it.id === draggedId ? [i] : [])), [rows, focusedId, draggedId]);
  const rangeExtractor = useCallback((r: Range) => [...new Set([...defaultRangeExtractor(r), ...keep])].sort((a, b) => a - b), [keep]);
  const height = touch ? 48 : 40;
  // eslint-disable-next-line react-hooks/incompatible-library -- its functions are called in this render only, never passed on or memoised
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => height,
    getItemKey: (i) => rows[i].id,
    overscan: 6,
    rangeExtractor,
  });
  useLayoutEffect(() => virtualizer.measure(), [virtualizer, height]);

  // The focused row went away (dated or deleted by someone else): to the search box, not to <body>.
  const box = useRef<HTMLElement | null>(null);
  const setBox = useCallback(
    (el: HTMLElement | null) => {
      box.current = el;
      setNodeRef(el);
    },
    [setNodeRef],
  );
  const inside = useRef(false);
  useLayoutEffect(() => {
    if (inside.current && draggedId === null && document.activeElement === document.body) box.current?.querySelector<HTMLElement>("input")?.focus({ preventScroll: true });
  });

  return (
    <section
      id={TRAY_ID}
      ref={setBox}
      data-tray=""
      aria-labelledby={`${TRAY_ID}-title`}
      onKeyDown={(e) => {
        if (e.key === "Escape" && onClose && draggedId === null && !e.defaultPrevented) onClose();
      }}
      onFocus={(e) => {
        inside.current = true;
        setFocusedId(e.target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId ?? null);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget) && document.hasFocus()) inside.current = false;
      }}
      className={cn(
        "sticky top-6 flex max-h-[calc(100dvh-3rem)] min-h-72 w-70 shrink-0 flex-col gap-2 self-stretch rounded-card border bg-surface p-2",
        isOver ? "border-accent bg-accent/10!" : "border-border",
      )}
    >
      <h3 id={`${TRAY_ID}-title`} className="px-1 pt-1 text-sm font-bold">
        {noDueTitle(items.length)}
      </h3>
      <div className="relative">
        <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <input
          type="text"
          aria-label="Cari task tanpa tenggat"
          placeholder="Cari task…"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-h-9 w-full rounded-control border border-border-strong bg-surface pl-8 pr-2 text-sm text-text placeholder:text-muted [@media(hover:none)]:min-h-11"
        />
      </div>
      {rows.length === 0 ? (
        <p role="status" className="px-2 py-6 text-center text-sm text-muted">
          {query.trim() ? "Tidak ada task yang cocok." : noDueEmptyText(filtered)}
        </p>
      ) : (
        <div ref={scroller} tabIndex={-1} className="-mx-1 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 [scrollbar-color:var(--border-strong)_transparent] [scrollbar-width:thin]">
          <ul aria-label="Task tanpa tenggat" className="relative" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map(({ index, start }) => {
              const it = rows[index];
              return (
                <CalendarChip
                  key={it.id}
                  size="tray"
                  top={start}
                  item={it}
                  category={categoryOf(it)}
                  overdue={false}
                  href={hrefFor(it)}
                  onOpen={onOpen}
                />
              );
            })}
          </ul>
        </div>
      )}
      {found.length > MAX_NO_DUE && (
        <p className="px-1 text-xs text-muted">
          {MAX_NO_DUE} dari {found.length} task ditampilkan. Persempit dengan pencarian.
        </p>
      )}
    </section>
  );
}
