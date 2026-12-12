"use client";

import { Plus } from "lucide-react";
import { memo } from "react";
import { cn } from "@/components/ui/cn";
import { dayCellLabel, isOverdue } from "@/lib/calendar";
import type { Item, StatusCategory } from "@/lib/types";
import { formatDayMonth, formatWeekdayDayMonth } from "@/lib/wib";
import { CalendarChip } from "./CalendarChip";

/** Chips in a cell; the rest is behind "+{n} lainnya". */
export const MAX_CHIPS = 3;
/** A day number, three chips and "+{n} lainnya": every week has this height, so no change of tasks moves the grid. */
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

export const DayCell = memo(function DayCell({ date, items, today, inMonth, weekend, stop, open, readOnly, categoryOf, hrefFor, onOpen, onDay }: DayCellProps) {
  const name = formatWeekdayDayMonth(date);
  const tabIndex = stop ? 0 : -1;
  const isToday = date === today;
  const rest = items.length - MAX_CHIPS;
  const day = Number(date.slice(8));
  return (
    <div
      role="gridcell"
      data-cal-day={date}
      aria-label={dayCellLabel(date, items.length)}
      aria-current={isToday ? "date" : undefined}
      tabIndex={tabIndex}
      className={cn(
        // Cells touch: the ring sits inside (! because the app's :focus-visible rule is unlayered). The weekday row covers
        // the top of the window: a day brought into view stops under it.
        "group/day flex min-w-0 scroll-mt-9 flex-col gap-0.5 border-b border-r border-border p-1 max-lg:px-0.5 outline-offset-[-2px]! [&:nth-child(7)]:border-r-0",
        CELL_HEIGHT,
        weekend ? "bg-surface-muted" : "bg-surface",
      )}
    >
      <div className="flex h-6 items-center justify-between">
        <span
          aria-hidden
          className={cn(
            "inline-flex h-6 min-w-6 items-center justify-center whitespace-nowrap rounded-chip px-1 text-xs tabular-nums",
            isToday ? "bg-accent-text font-bold text-on-accent" : inMonth ? "font-semibold text-text" : "text-text/70", // not --muted: below 4.5:1 on a weekend
          )}
        >
          {day === 1 && !isToday ? formatDayMonth(date) : day}
        </span>
        {!readOnly && (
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
      {items.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-0.5">
          {items.slice(0, MAX_CHIPS).map((it) => {
            const category = categoryOf(it);
            return <CalendarChip key={it.id} item={it} category={category} overdue={isOverdue(it, today, category)} href={hrefFor(it)} onOpen={onOpen} tabIndex={tabIndex} />;
          })}
        </ul>
      )}
      {rest > 0 && (
        <button
          type="button"
          aria-label={`${rest} task lain pada ${name}`}
          aria-haspopup="dialog"
          aria-expanded={open === "list"}
          tabIndex={tabIndex}
          onClick={(e) => onDay(date, "list", e.currentTarget)}
          className="h-[22px] truncate rounded-[6px] px-1 text-left text-xs font-semibold max-lg:px-0.5 max-lg:text-[11px] max-lg:tracking-tight text-accent-text hover:bg-accent/15"
        >
          +{rest} lainnya
        </button>
      )}
    </div>
  );
});
