"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/components/ui/cn";
import { chipsByDay, monthGrid, monthOf, monthTitle, sameDayIn, shiftMonth, WEEKDAYS } from "@/lib/calendar";
import { parseQuickAdd } from "@/lib/quickadd";
import { showSnackbar } from "@/lib/snackbar";
import type { Item, Member, StatusCategory } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { addDays } from "@/lib/wib";
import { DayCell, type DayMode } from "./DayCell";
import { DayPopover } from "./DayPopover";
import { MonthNav, type MonthChange } from "./MonthNav";
import { useStableDays } from "./useStableDays";

const NO_ITEMS: readonly Item[] = [];

/** The day a key moves to from `date`, or null for a key that is not the grid's. */
function dayMove(date: string, key: string): string | null {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  switch (key) {
    case "ArrowLeft":
      return addDays(date, -1);
    case "ArrowRight":
      return addDays(date, 1);
    case "ArrowUp":
      return addDays(date, -7);
    case "ArrowDown":
      return addDays(date, 7);
    case "Home":
      return addDays(date, -weekday);
    case "End":
      return addDays(date, 6 - weekday);
    case "PageUp":
      return sameDayIn(date, shiftMonth(monthOf(date), -1));
    case "PageDown":
      return sameDayIn(date, shiftMonth(monthOf(date), 1));
    default:
      return null;
  }
}

interface OpenDay {
  date: string;
  mode: DayMode;
  /** The quick add starts with this text. */
  draft: string;
  /** Its day is not on screen yet. */
  wait: boolean;
}

export interface MonthGridProps {
  month: string;
  today: string;
  onMonthChange: MonthChange;
  items: ReadonlyMap<string, Item>;
  categoryOf: (it: Item) => StatusCategory;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
  members: Member[];
  onAdd: (text: string, date: string) => Promise<string | null>;
  addDisabled: boolean;
  targetName?: string;
  readOnly: boolean;
  /** Between the month header and the grid: the empty-month bar, NoFilterMatches, EmptyProject. */
  notice?: ReactNode;
}

/**
 * The month as a 7 × 6 ARIA grid (spec §5.3), tasks on their due date only (G5). The grid's tab stop is a date,
 * not a cell: the arrows, Home/End and PageUp/PageDown move it, also into another month, and it stays on that
 * date whatever changes in the cells.
 */
export function MonthGrid({ month, today, onMonthChange, items, categoryOf, hrefFor, onOpen, members, onAdd, addDisabled, targetName, readOnly, notice }: MonthGridProps) {
  const narrow = useMediaQuery("(max-width: 1023px)");
  const dates = useMemo(() => monthGrid(month), [month]);
  const days = useStableDays(useMemo(() => chipsByDay(items.values(), dates, categoryOf), [items, dates, categoryOf]));

  // --- focus
  const grid = useRef<HTMLDivElement>(null);
  /** The date last focused or chosen; null: none yet. May be in a month that is not on screen yet. */
  const [active, setActive] = useState<string | null>(null);
  const stop = active === null ? (monthOf(today) === month ? today : `${month}-01`) : dates.includes(active) ? active : sameDayIn(active, month);
  /** The grid holds the focus (also after the focused element was removed, until the user moves on). */
  const focusInside = useRef(false);
  /** A key moved the tab stop: focus it once its day is on screen. */
  const moveFocus = useRef(false);
  /** "Hari ini": bring today into view once its month is on screen. */
  const showToday = useRef(false);
  const focusStop = useCallback((scroll = false) => {
    const el = grid.current?.querySelector<HTMLElement>('[data-cal-day][tabindex="0"]');
    el?.focus({ preventScroll: true });
    if (scroll) el?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const scrollToToday = () => grid.current?.querySelector(`[data-cal-day="${today}"]`)?.scrollIntoView?.({ block: "nearest" });

  useLayoutEffect(() => {
    // The month of `active` arrives with the URL, a render or two later: until then the old day keeps the focus.
    const arrived = stop === active;
    if (showToday.current && monthOf(today) === month) {
      showToday.current = false;
      scrollToToday();
    }
    const move = moveFocus.current && arrived;
    if (move) moveFocus.current = false;
    // The focused task, button or day went away (someone else's change, a new month): the browser left the focus on <body>.
    const lost = focusInside.current && (document.activeElement === null || document.activeElement === document.body);
    if (move || lost) focusStop(move);
  });

  function onFocus(e: FocusEvent<HTMLDivElement>) {
    focusInside.current = true;
    const date = e.target.closest<HTMLElement>("[data-cal-day]")?.dataset.calDay;
    if (date) setActive(date);
  }
  function onBlur(e: FocusEvent<HTMLDivElement>) {
    // Another window or tab in front is not leaving the grid: the browser gives the focus back afterwards.
    if (e.currentTarget.contains(e.relatedTarget) || !document.hasFocus()) return;
    focusInside.current = moveFocus.current = false;
  }
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const cell = e.target as HTMLElement;
    // Only keys on a day itself: those on a chip or button inside it are that control's.
    if (cell.dataset.calDay === undefined || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!e.repeat) onDay(cell.dataset.calDay, "list", cell);
      return;
    }
    // From the last key's day: its month may not be on screen yet.
    const next = dayMove(active ?? stop, e.key);
    if (next === null) return;
    e.preventDefault();
    moveFocus.current = true;
    setActive(next);
    if (!dates.includes(next) || e.key === "PageUp" || e.key === "PageDown") onMonthChange(() => monthOf(next));
  }
  function goToday() {
    // Already this month: nothing would render again, so now; otherwise with the month.
    if (monthOf(today) === month) scrollToToday();
    else showToday.current = true;
    setActive(today);
    onMonthChange(null);
  }

  // --- the popover of one day: its tasks, or its quick add
  const [open, setOpen] = useState<OpenDay | null>(null);
  /** What each day's quick add was left with, and what is on its way to the server. */
  const drafts = useRef(new Map<string, string>());
  const sending = useRef(new Map<string, string>());
  const opener = useRef<HTMLElement | null>(null);
  const onDay = useCallback((date: string, mode: DayMode, from: HTMLElement) => {
    opener.current = from;
    const left = drafts.current.get(date) ?? "";
    const draft = left.trim() === sending.current.get(date) ? "" : left;
    setOpen((o) => (o?.date === date && o.mode === mode ? null : { date, mode, draft, wait: false }));
  }, [setOpen]);
  const close = useCallback(() => setOpen(null), [setOpen]);
  const onDraft = useCallback((date: string, text: string) => void drafts.current.set(date, text), []);
  async function add(text: string, date: string) {
    sending.current.set(date, text);
    const error = await onAdd(text, date);
    if (sending.current.get(date) === text) sending.current.delete(date);
    if (!error && drafts.current.get(date)?.trim() === text) drafts.current.delete(date);
    return error;
  }
  function onLateFailure(date: string, text: string, message: string) {
    showSnackbar({
      text: `"${parseQuickAdd(text, { members }).title}" belum dibuat: ${message}`,
      action: {
        label: "Buka lagi",
        run: () => {
          const wait = !grid.current?.querySelector(`[data-cal-day="${date}"]`);
          opener.current = null;
          setOpen({ date, mode: "add", draft: text, wait });
          if (wait) onMonthChange(() => monthOf(date));
        },
      },
    });
  }
  // A popover reopened on another month waits for its day; one to add closes when the project is archived.
  if (open?.wait && dates.includes(open.date)) setOpen({ ...open, wait: false });
  if (readOnly && open?.mode === "add") setOpen(null);
  const openItems = useMemo(() => {
    if (!open) return NO_ITEMS;
    // The day may have left the grid while its popover is open.
    return days.get(open.date) ?? (dates.includes(open.date) ? NO_ITEMS : (chipsByDay(items.values(), [open.date], categoryOf).get(open.date) ?? NO_ITEMS));
  }, [open, days, dates, items, categoryOf]);

  return (
    <section aria-label="Kalender" className="flex flex-col gap-3">
      <MonthNav
        month={month}
        onMonthChange={(update) => {
          showToday.current = false; // "Hari ini" was not answered yet, and is no longer wanted
          onMonthChange(update);
        }}
        onToday={goToday}
      />
      {notice}
      <div
        ref={grid}
        role="grid"
        aria-label={`Kalender ${monthTitle(month)}`}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        // clip, not hidden: the weekday row sticks to the window, under the system bar.
        className="isolate overflow-clip rounded-card border border-border bg-surface"
      >
        <div role="row" className="sticky top-[var(--sysbar-h,0px)] z-10 grid grid-cols-7 border-b border-border bg-surface">
          {WEEKDAYS.map(([short, full]) => (
            <div key={short} role="columnheader" aria-label={full} className="px-2 py-1.5 text-xs font-semibold text-muted">
              {short}
            </div>
          ))}
        </div>
        {Array.from({ length: 6 }, (_, w) => (
          <div key={w} role="row" className={cn("grid grid-cols-7", w === 5 && "[&>*]:border-b-0")}>
            {dates.slice(w * 7, w * 7 + 7).map((date, i) => (
              <DayCell
                key={date}
                date={date}
                items={days.get(date) ?? NO_ITEMS}
                today={today}
                inMonth={monthOf(date) === month}
                weekend={i > 4}
                narrow={narrow}
                stop={date === stop}
                open={open?.date === date ? open.mode : null}
                readOnly={readOnly}
                categoryOf={categoryOf}
                hrefFor={hrefFor}
                onOpen={onOpen}
                onDay={onDay}
              />
            ))}
          </div>
        ))}
      </div>
      {open && !open.wait && (
        <DayPopover
          key={`${open.date} ${open.mode}`}
          day={open}
          items={openItems}
          today={today}
          categoryOf={categoryOf}
          hrefFor={hrefFor}
          onOpen={onOpen}
          members={members}
          onAdd={add}
          draft={open.draft}
          onDraft={onDraft}
          onLateFailure={onLateFailure}
          addDisabled={addDisabled}
          targetName={targetName}
          opener={opener}
          onClose={close}
          returnFocus={() => (opener.current?.isConnected ? opener.current.focus({ preventScroll: true }) : focusStop())}
        />
      )}
    </section>
  );
}
