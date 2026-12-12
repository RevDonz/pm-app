"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { monthTitle, shiftMonth } from "@/lib/calendar";

/**
 * A change to the month on screen, composed on the one last written to the URL (useSearchParams answers a
 * write in a transition, so two quick clicks would otherwise count once). null: this month, `cal=` removed.
 */
export type MonthChange = (update: ((latest: string) => string) | null) => void;

export interface MonthNavProps {
  month: string;
  onMonthChange: MonthChange;
  onToday: () => void;
  /** Phones: 44 px buttons over the full width. */
  large?: boolean;
  /** At the right end of the line. */
  trailing?: ReactNode;
}

/** "‹ Desember 2026 › Hari ini" (spec §5.1: the month is navigated here, never in the toolbar). */
export function MonthNav({ month, onMonthChange, onToday, large = false, trailing }: MonthNavProps) {
  const step = (n: number, label: string, Icon: typeof ChevronLeft) => (
    <button
      type="button"
      aria-label={label}
      title={large ? undefined : label}
      onClick={() => onMonthChange((latest) => shiftMonth(latest, n))}
      className={cn("inline-flex shrink-0 items-center justify-center rounded-control text-muted hover:bg-surface hover:text-text", large ? "size-11" : "size-9")}
    >
      <Icon aria-hidden className="size-5" />
    </button>
  );
  return (
    <div data-month-nav="" className="flex items-center gap-1 md:max-lg:gap-0.5">
      {step(-1, "Bulan sebelumnya", ChevronLeft)}
      {/* Read out when the month changes (also by the arrows in the grid). Wide enough for every month, so › stays under the pointer. */}
      <h2 aria-live="polite" className={cn("whitespace-nowrap text-center text-lg font-bold", large ? "min-w-0 flex-1" : "min-w-36")}>
        {monthTitle(month)}
      </h2>
      {step(1, "Bulan berikutnya", ChevronRight)}
      <Button variant="secondary" onClick={onToday} className="ml-1 shrink-0 md:max-lg:px-3!">
        Hari ini
      </Button>
      {trailing && <div className="ml-auto">{trailing}</div>}
    </div>
  );
}
