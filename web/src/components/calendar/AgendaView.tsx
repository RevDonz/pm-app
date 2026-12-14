"use client";

import { CalendarDays, CalendarOff } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { agendaDays, dayCellLabel, isOverdue, monthGrid, monthOf, WEEKDAYS } from "@/lib/calendar";
import type { Item, StatusCategory } from "@/lib/types";
import { formatWeekdayDayMonth } from "@/lib/wib";
import { CalendarChip } from "./CalendarChip";
import { MonthNav, type MonthChange } from "./MonthNav";
import { NoDueList } from "./NoDueList";

/** A filter that matches tasks, none of them due in this month (grid and agenda). */
export const NO_MATCH_THIS_MONTH = "Tidak ada task yang cocok di bulan ini.";

export interface AgendaViewProps {
  month: string;
  today: string;
  onMonthChange: MonthChange;
  items: ReadonlyMap<string, Item>;
  categoryOf: (it: Item) => StatusCategory;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
  /** `items` is a filtered subset of the project. */
  filtered: boolean;
  /** Instead of the days: NoFilterMatches, EmptyProject. */
  notice?: ReactNode;
}

/**
 * Kalender on phones (spec §5.3): the month and its weeks on top, then the days that have tasks, each under a
 * sticky header. Nothing is dragged here; a due date changes in the task panel.
 */
export function AgendaView({ month, today, onMonthChange, items, categoryOf, hrefFor, onOpen, filtered, notice }: AgendaViewProps) {
  const days = useMemo(() => agendaDays(items.values(), month, categoryOf), [items, month, categoryOf]);
  const noDue = useMemo(() => [...items.values()].filter((it) => !it.due_date), [items]);
  const count = useMemo(() => new Map(days.map((d) => [d.date, d.items.length])), [days]);
  const weeks = useMemo(() => {
    const dates = monthGrid(month);
    return Array.from({ length: 6 }, (_, w) => dates.slice(w * 7, w * 7 + 7)).filter((w) => w.some((d) => monthOf(d) === month));
  }, [month]);

  const root = useRef<HTMLDivElement>(null);
  /** Brings a day's tasks to the top of the screen; the focus goes to its header, so the next Tab is its first task. */
  function goTo(date: string) {
    const day = root.current?.querySelector<HTMLElement>(`[data-agenda-day="${date}"]`);
    day?.scrollIntoView?.({ block: "start" });
    day?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
  }

  // The strip shows the week of today, else the month's first one.
  const strip = useRef<HTMLDivElement>(null);
  const todayWeek = Math.max(0, weeks.findIndex((w) => w.includes(today) && monthOf(today) === month));
  useLayoutEffect(() => {
    const el = strip.current;
    const week = el?.children[todayWeek] as HTMLElement | undefined;
    if (el && week) el.scrollLeft = week.offsetLeft - el.offsetLeft;
  }, [month, todayWeek]);

  // "Hari ini": this month, then today or the next day that has tasks, once that month is on screen.
  const showToday = useRef(false);
  useLayoutEffect(() => {
    if (!showToday.current || monthOf(today) !== month) return;
    showToday.current = false;
    const next = days.find((d) => d.date >= today);
    if (next) root.current?.querySelector(`[data-agenda-day="${next.date}"]`)?.scrollIntoView?.({ block: "start" });
  });
  const [, again] = useState(0);
  function goToday() {
    showToday.current = true;
    again((n) => n + 1); // already this month: the URL does not change, so nothing else renders
    onMonthChange(null);
  }

  // --- "Tanpa tenggat (n)"
  const [noDueOpen, setNoDueOpen] = useState(false);
  const noDueButton = useRef<HTMLButtonElement>(null);
  /** Chosen in the sheet: opens once the sheet has given the focus back, so the task panel returns to the button. */
  const chosen = useRef<Item | null>(null);

  return (
    <div ref={root} className="flex flex-col gap-3">
      <MonthNav large month={month} onMonthChange={onMonthChange} onToday={goToday} />
      <div
        ref={strip}
        role="group"
        aria-label="Pilih hari"
        // Scrolls with the arrow keys too, also in a month without a day to press.
        tabIndex={0}
        className="flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain rounded-card border border-border bg-surface [scrollbar-width:none]"
      >
        {weeks.map((week) => (
          <div key={week[0]} className="grid w-full shrink-0 snap-start grid-cols-7 py-1">
            {week.map((date, i) => {
              const n = count.get(date) ?? 0;
              // A column header, not part of the day button's label (WCAG 2.5.3: its name is the date in words).
              const letter = (
                <span aria-hidden className="text-xs text-muted">
                  {WEEKDAYS[i][0]}
                </span>
              );
              const face = (
                <>
                  <span
                    className={cn(
                      "inline-flex size-7 items-center justify-center rounded-full text-sm tabular-nums",
                      date === today ? "bg-accent-text font-bold text-on-accent" : n > 0 ? "font-bold text-text" : "text-muted",
                    )}
                  >
                    {Number(date.slice(8))}
                  </span>
                  <span className={cn("size-1.5 rounded-full", n > 0 && "bg-accent")} />
                </>
              );
              const box = "flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 rounded-control";
              if (monthOf(date) !== month)
                return (
                  <span key={date} aria-hidden className={cn(box, "justify-start pt-1.5")}>
                    {letter}
                  </span>
                );
              return n > 0 ? (
                <div key={date} className={box}>
                  {letter}
                  <button type="button" aria-label={dayCellLabel(date, n)} aria-current={date === today ? "date" : undefined} onClick={() => goTo(date)} className="flex min-h-11 w-full flex-col items-center justify-center gap-0.5 rounded-control outline-offset-[-2px]! active:bg-bg">
                    {face}
                  </button>
                </div>
              ) : (
                // Nothing to go to: not a button, and the list below says the same.
                <span key={date} aria-hidden className={box}>
                  {letter}
                  {face}
                </span>
              );
            })}
          </div>
        ))}
      </div>
      <Button ref={noDueButton} variant="secondary" size="lg" onClick={() => setNoDueOpen(true)} aria-haspopup="dialog" className="w-full">
        <CalendarOff aria-hidden className="size-4 text-muted" />
        Tanpa tenggat ({noDue.length})
      </Button>

      {notice ??
        (days.length === 0 ? (
          <EmptyState role="status" icon={CalendarDays} text={filtered ? NO_MATCH_THIS_MONTH : "Tidak ada task bertenggat bulan ini."} />
        ) : (
          days.map(({ date, items: list }) => (
            <section key={date} data-agenda-day={date} aria-labelledby={`agenda-${date}`}>
              <h3
                id={`agenda-${date}`}
                tabIndex={-1}
                className="sticky top-0 z-10 -mx-4 flex items-center gap-2 bg-bg px-4 py-2 text-sm font-bold outline-offset-[-2px]!"
              >
                {formatWeekdayDayMonth(date)}
              </h3>
              <ul className="flex flex-col gap-1.5">
                {list.map((it) => {
                  const category = categoryOf(it);
                  return <CalendarChip key={it.id} size="row" item={it} category={category} overdue={isOverdue(it, today, category)} href={hrefFor(it)} onOpen={onOpen} />;
                })}
              </ul>
            </section>
          ))
        ))}

      <Dialog
        open={noDueOpen}
        onOpenChange={setNoDueOpen}
        title={`Tanpa tenggat (${noDue.length})`}
        variant="sheet"
        className="px-4 pt-5 max-md:pb-[max(var(--sysbar-h,0px),env(safe-area-inset-bottom))]"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          noDueButton.current?.focus();
          const it = chosen.current;
          chosen.current = null;
          if (it) onOpen(it);
        }}
      >
        <div className="-mx-4 mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-border px-4 py-3">
          <NoDueList
            items={noDue}
            filtered={filtered}
            categoryOf={categoryOf}
            hrefFor={hrefFor}
            onOpen={(it) => {
              chosen.current = it;
              setNoDueOpen(false);
            }}
          />
        </div>
      </Dialog>
    </div>
  );
}
