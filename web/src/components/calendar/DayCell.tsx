"use client";

import { useDroppable } from "@dnd-kit/core";
import { Plus } from "lucide-react";
import { memo } from "react";
import { cn } from "@/components/ui/cn";
import { dayCellLabel, isOverdue } from "@/lib/calendar";
import type { Item, StatusCategory } from "@/lib/types";
import { formatDayMonth, formatWeekdayDayMonth } from "@/lib/wib";
import { CalendarChip } from "./CalendarChip";

/**
 * How much room a day has: "cell" for a key and a title on one line; "narrow" (about 60 px) for two lines;
 * "tiny" (768–1023 px with the tray open) only for how many tasks there are.
 */
export type Density = "cell" | "narrow" | "tiny";
/** Chips in a cell; the rest is behind "+{n} lainnya". */
const MAX_CHIPS: Record<Density, number> = { cell: 3, narrow: 2, tiny: 0 };
/** A day number, its chips and "+{n} lainnya": every week has this height, so no change of tasks moves the grid. */
export const CELL_HEIGHT = "min-h-32";

/** What the popover on a day shows: its tasks, or the quick add for that day. */
export type DayMode = "list" | "add";

export interface DayCellProps {
  date: string;
  /** This day's tasks, in order; the same array while none of them changed (the cell is memoised). */
  items: readonly Item[];
  today: string;
  inMonth: boolean;
  weekend: boolean;
  density: Density;
  /** The grid's tab stop: this cell, then its own controls. */
  stop: boolean;
  /** The popover open on this day. */
  open: DayMode | null;
  /** An archived project: no "+". */
  readOnly: boolean;
  categoryOf: (it: Item) => StatusCategory;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
  onDay: (date: string, mode: DayMode, opener: HTMLElement) => void;
}

/** A day, and the place to drop a chip on. A drag renders this thin wrapper for every day; the face only where it enters or leaves. */
export const DayCell = memo(function DayCell(props: DayCellProps) {
  const { setNodeRef, isOver } = useDroppable({ id: props.date });
  return <DayFace {...props} dropRef={setNodeRef} over={isOver} />;
});

interface FaceProps extends DayCellProps {
  dropRef: (el: HTMLElement | null) => void;
  over: boolean;
}

const DayFace = memo(function DayFace({ date, items, today, inMonth, weekend, density, stop, open, readOnly, categoryOf, hrefFor, onOpen, onDay, dropRef, over }: FaceProps) {
  const name = formatWeekdayDayMonth(date);
  const tabIndex = stop ? 0 : -1;
  const isToday = date === today;
  const size = density === "cell" ? "cell" : "narrow";
  const shown = MAX_CHIPS[density];
  const rest = items.length - shown;
  const day = Number(date.slice(8));
  return (
    <div
      ref={dropRef}
      role="gridcell"
      data-cal-day={date}
      aria-label={dayCellLabel(date, items.length)}
      aria-current={isToday ? "date" : undefined}
      tabIndex={tabIndex}
      className={cn(
        // Cells touch: the ring sits inside (! because the app's :focus-visible rule is unlayered). The weekday row covers
        // the top of the window: a day brought into view stops under it.
        "group/day flex min-w-0 scroll-mt-9 flex-col gap-0.5 border-b border-r border-border outline-offset-[-2px]! [&:nth-child(7)]:border-r-0",
        CELL_HEIGHT,
        density === "cell" ? "p-1" : "px-0.5 py-1",
        weekend ? "bg-surface-muted" : "bg-surface",
        over && "bg-accent/15! shadow-[inset_0_0_0_2px_var(--accent)]",
      )}
    >
      <div className="flex h-6 items-center justify-between">
        <span
          aria-hidden
          className={cn(
            "inline-flex h-6 items-center justify-center whitespace-nowrap rounded-chip text-xs tabular-nums",
            density === "tiny" ? "w-full" : "min-w-6 px-1",
            isToday ? "bg-accent-text font-bold text-on-accent" : inMonth ? "font-semibold text-text" : "text-text/70", // not --muted: below 4.5:1 on a weekend
          )}
        >
          {day === 1 && !isToday && density !== "tiny" ? formatDayMonth(date) : day}
        </span>
        {!readOnly && density !== "tiny" && (
          <button
            type="button"
            aria-label={`Tambah task bertenggat ${name}`}
            title="Tambah task"
            aria-haspopup="dialog"
            aria-expanded={open === "add"}
            tabIndex={tabIndex}
            onClick={(e) => onDay(date, "add", e.currentTarget)}
            className={cn(
              "inline-flex size-6 items-center justify-center rounded-control text-muted hover:bg-accent/15 hover:text-accent-text",
              "opacity-0 focus-visible:opacity-100 group-focus-within/day:opacity-100 group-hover/day:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100",
            )}
          >
            <Plus aria-hidden className="size-4" />
          </button>
        )}
      </div>
      {items.length > 0 && shown > 0 && (
        <ul className="flex min-w-0 flex-col gap-0.5">
          {items.slice(0, shown).map((it) => {
            const category = categoryOf(it);
            return <CalendarChip key={it.id} size={size} item={it} category={category} overdue={isOverdue(it, today, category)} href={hrefFor(it)} onOpen={onOpen} tabIndex={tabIndex} />;
          })}
        </ul>
      )}
      {rest > 0 && (
        <button
          type="button"
          aria-label={shown > 0 ? `+${rest} lainnya pada ${name}` : `${rest} task pada ${name}`}
          aria-haspopup="dialog"
          aria-expanded={open === "list"}
          tabIndex={tabIndex}
          onClick={(e) => onDay(date, "list", e.currentTarget)}
          className={cn("truncate rounded-[6px] font-semibold text-accent-text hover:bg-accent/15", density === "cell" ? "h-[22px] px-1 text-left text-xs" : shown > 0 ? "h-5 text-left text-[11px] tracking-tighter" : "h-6 bg-accent/15 text-center text-xs")}
        >
          {shown > 0 ? `+${rest} lainnya` : rest}
        </button>
      )}
    </div>
  );
});
