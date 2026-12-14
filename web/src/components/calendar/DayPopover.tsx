"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { QuickAdd } from "@/components/board/QuickAdd";
import { cn } from "@/components/ui/cn";
import { Popover } from "@/components/ui/Popover";
import { isOverdue } from "@/lib/calendar";
import type { Item, Member, StatusCategory } from "@/lib/types";
import { formatWeekdayDayMonth } from "@/lib/wib";
import { CalendarChip } from "./CalendarChip";
import type { DayMode } from "./DayCell";

export interface DayPopoverProps {
  day: { date: string; mode: DayMode };
  /** The day's tasks (also when the day left the grid). */
  items: readonly Item[];
  today: string;
  categoryOf: (it: Item) => StatusCategory;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
  members: Member[];
  /** Creates a task due on the popover's own date, the one the user saw. */
  onAdd: (text: string, date: string) => Promise<string | null>;
  addDisabled: boolean;
  /** The text this day's quick add was left with. */
  draft: string;
  onDraft: (date: string, text: string) => void;
  /** A create that failed after the popover was closed: nothing here can show it any more. */
  onLateFailure: (date: string, text: string, message: string) => void;
  /** The status a new task gets, for the hint. */
  targetName?: string;
  /** The button it was opened from, or the day itself (Enter, a tap): pressing it again closes the popover. */
  opener: RefObject<HTMLElement | null>;
  /** A chip was picked up here: out of the way of the days, but mounted, since the drag began in it. */
  hidden: boolean;
  onClose: () => void;
  /** Gives the focus back to the opener, or to the grid's tab stop. */
  returnFocus: () => void;
}

/**
 * One day of the month grid in a popover: all its tasks (Enter on the day, "+{n} lainnya"), or a quick add
 * whose tasks are due that day ("+"). It belongs to a date, not to a cell: a remote change, another month or
 * a new WIB day under it changes neither the date nor what is typed. Render it with `key` date + mode.
 */
export function DayPopover({ day: { date, mode }, items, today, categoryOf, hrefFor, onOpen, members, onAdd, addDisabled, draft, onDraft, onLateFailure, targetName, opener, hidden, onClose, returnFocus }: DayPopoverProps) {
  const name = formatWeekdayDayMonth(date);
  const anchorTo = useCallback(() => document.querySelector(`[role="grid"] [data-cal-day="${date}"]`), [date]);
  /** A task chosen here opens once the popover has given the focus back: the task panel returns to the day. */
  const chosen = useRef<Item | null>(null);
  const choose = useCallback(
    (it: Item) => {
      chosen.current = it;
      onClose();
    },
    [onClose],
  );

  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => void (shown.current = false);
  }, []);
  async function add(text: string) {
    const error = await onAdd(text, date);
    if (error && !shown.current) onLateFailure(date, text, error);
    return error;
  }

  // A task that had the focus may leave the day, and a reload of the project disables the input for a moment:
  // the focus stays in the popover, and comes back to the input.
  const box = useRef<HTMLDivElement>(null);
  const inside = useRef(false);
  useLayoutEffect(() => {
    const dialog = box.current?.closest<HTMLElement>('[role="dialog"]');
    const at = document.activeElement;
    if (inside.current && dialog && (at === document.body || at === dialog)) (box.current?.querySelector<HTMLElement>("input:not(:disabled), a") ?? dialog).focus();
  });

  return (
    <Popover
      open
      onOpenChange={(o) => !o && onClose()}
      title={mode === "add" ? `Tambah task bertenggat ${name}` : `Task bertenggat ${name}`}
      anchorTo={anchorTo}
      className={cn("p-3!", mode === "list" ? "w-96" : "w-80", hidden && "pointer-events-none opacity-0")}
      onOpenAutoFocus={(e) => {
        const first = box.current?.querySelector<HTMLElement>("a");
        if (!first) return;
        e.preventDefault();
        first.focus();
      }}
      // Esc closes the open "@" suggestions first.
      onEscapeKeyDown={(e) => {
        if (e.target instanceof Element && e.target.getAttribute("aria-expanded") === "true") e.preventDefault();
      }}
      onInteractOutside={(e) => {
        if (e.target instanceof Node && opener.current?.contains(e.target) && (opener.current instanceof HTMLButtonElement || window.matchMedia("(hover: none)").matches)) e.preventDefault();
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        const it = chosen.current;
        // A press on something else has the focus already.
        if (it || document.activeElement === document.body || document.activeElement === null) returnFocus();
        if (it) onOpen(it);
      }}
    >
      <div
        ref={box}
        onFocus={() => (inside.current = true)}
        onBlur={(e) => {
          const left = !e.currentTarget.contains(e.relatedTarget) && document.hasFocus();
          if (left && !(e.target instanceof HTMLInputElement && e.target.disabled)) inside.current = false;
        }}
      >
        <p aria-hidden className="mb-2 flex items-baseline justify-between gap-2">
          <span className="font-semibold">{name}</span>
          {mode === "list" && items.length > 0 && <span className="text-xs text-muted">{items.length} task</span>}
        </p>
        {mode === "add" ? (
          <>
            <QuickAdd label={`Tambah task bertenggat ${name}`} placeholder="Tambah task… (Enter)" members={members} disabled={addDisabled} onSubmit={add} defaultText={draft} onTextChange={(text) => onDraft(date, text)} />
            {targetName && <p className="mt-1.5 text-xs text-muted">Masuk ke {targetName} dengan tenggat {name}.</p>}
          </>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted">Tidak ada task bertenggat.</p>
        ) : (
          <ul aria-label={`Task bertenggat ${name}`} className="flex flex-col gap-1">
            {items.map((it) => {
              const category = categoryOf(it);
              return <CalendarChip key={it.id} size="list" item={it} category={category} overdue={isOverdue(it, today, category)} href={hrefFor(it)} onOpen={choose} />;
            })}
          </ul>
        )}
      </div>
    </Popover>
  );
}
