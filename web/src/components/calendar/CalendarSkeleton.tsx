import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/Skeleton";
import { WEEKDAYS } from "@/lib/calendar";
import { CELL_HEIGHT } from "./DayCell";

/** Grey chips per day of the first weeks: uneven, as a real month is. */
const CHIPS = [0, 1, 0, 2, 0, 0, 0, 2, 0, 3, 1, 0, 0, 0, 0, 1, 1, 0, 2, 0, 1];

/** Kalender while the project loads (spec §5.3): the month grid from 768 px up, the agenda on phones. */
export function CalendarSkeleton({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <div role="status" aria-label="Memuat kalender" className="flex flex-col gap-3">
      {!readOnly && <Skeleton className="h-11 max-w-xl rounded-control md:h-9" />}
      <Skeleton className="h-11 rounded-control md:h-9 md:w-72" />
      <div aria-hidden className="overflow-hidden rounded-card border border-border bg-surface max-md:hidden">
        <div className="grid grid-cols-7 border-b border-border">
          {WEEKDAYS.map(([short]) => (
            <div key={short} className="px-2 py-1.5 text-xs font-semibold text-muted">
              {short}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {Array.from({ length: 42 }, (_, i) => (
            <div key={i} className={cn("flex flex-col gap-0.5 border-border p-1 max-lg:px-0.5", CELL_HEIGHT, i % 7 < 6 && "border-r", i < 35 && "border-b", i % 7 > 4 ? "bg-surface-muted" : "bg-surface")}>
              <Skeleton className="m-0.5 size-5 rounded-full" />
              {Array.from({ length: CHIPS[i] ?? 0 }, (_, j) => (
                <Skeleton key={j} className="h-[22px] rounded-[6px]" />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div aria-hidden className="flex flex-col gap-3 md:hidden">
        <Skeleton className="h-16 rounded-card" />
        <Skeleton className="h-11 rounded-control" />
        {[2, 1, 3].map((n, i) => (
          <div key={i} className="flex flex-col gap-1.5">
            <Skeleton className="my-1.5 h-4 w-24 rounded-control" />
            {Array.from({ length: n }, (_, j) => (
              <Skeleton key={j} className="h-11 rounded-control" />
            ))}
          </div>
        ))}
      </div>
      <span className="sr-only">Memuat kalender…</span>
    </div>
  );
}
