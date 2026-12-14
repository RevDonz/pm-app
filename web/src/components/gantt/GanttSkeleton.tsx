import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/Skeleton";
import { ganttHeader } from "./GanttAxis";
import { GANTT_VARS } from "./GanttLeftPanel";

/** Where each grey bar starts and how long it is, in % of the timeline. */
const BARS = [[4, 30], [10, 22], [12, 40], [20, 14], [26, 34], [34, 18], [38, 44], [46, 24], [52, 30], [60, 22]] as const;

/** Gantt while the project loads: the quick add's line, the header and 10 rows with a bar (spec §5.4). */
export function GanttSkeleton({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <div role="status" aria-label="Memuat Gantt" className={cn(GANTT_VARS, "overflow-hidden rounded-card border border-border bg-surface")}>
      <div aria-hidden>
        <div className="flex items-center justify-between gap-4 border-b border-border px-2 py-2 max-md:flex-col max-md:items-stretch">
          {readOnly ? <span /> : <Skeleton className="h-11 rounded-control md:h-9 md:w-full md:max-w-xl" />}
          <Skeleton className="h-11 w-56 shrink-0 rounded-control md:h-9" />
        </div>
        <div className="border-b border-border" style={{ height: ganttHeader("week") }} />
        {BARS.map(([left, width], i) => (
          <div key={i} data-skeleton-row="" className="flex h-11 border-b border-border md:h-10">
            <div className="flex w-[var(--gantt-panel)] shrink-0 items-center border-r border-border px-3">
              <Skeleton className={cn("h-4 rounded-control", i % 3 === 0 ? "w-4/5" : i % 3 === 1 ? "w-3/5" : "w-2/3")} />
            </div>
            <div className="relative min-w-0 flex-1">
              <div className="absolute top-1/2 -mt-3" style={{ left: `${left}%`, width: `${width}%` }}>
                <Skeleton className="h-6 rounded-[5px]" />
              </div>
            </div>
          </div>
        ))}
      </div>
      <span className="sr-only">Memuat Gantt…</span>
    </div>
  );
}
