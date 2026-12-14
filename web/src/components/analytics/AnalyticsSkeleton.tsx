import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/Skeleton";
import { CHART_CARD } from "./ChartCard";

/** The charts' grid: two columns from 1024 px, Dibuat vs selesai across both. */
export const CHART_GRID = "grid grid-cols-1 gap-4 lg:grid-cols-2";

function Cards({ n }: { n: 4 | 5 }) {
  return (
    <div className={cn("grid grid-cols-2 gap-3", n === 5 ? "lg:grid-cols-5" : "md:grid-cols-4")}>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 rounded-card border border-border bg-surface px-3 py-3 lg:px-4">
          <Skeleton className="h-4 w-20 max-w-full rounded-control" />
          <Skeleton className="h-7 w-12 rounded-control" />
        </div>
      ))}
    </div>
  );
}

const Loading = () => (
  <p role="status" className="sr-only">
    Memuat analitik…
  </p>
);

const ProgressSkeleton = () => (
  <div className={CHART_CARD}>
    <Skeleton className="h-5 w-32 rounded-control" />
    <Skeleton className="h-6 w-48 max-w-full rounded-control" />
    <Skeleton className="h-2 w-full rounded-chip" />
  </div>
);

export function AnalyticsSkeleton() {
  return (
    <div data-analytics-skeleton="" className="flex flex-col gap-4">
      <Loading />
      <ProgressSkeleton />
      <Cards n={5} />
      <div className={CHART_GRID}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className={cn(CHART_CARD, i === 4 && "lg:col-span-2")}>
            <Skeleton className="h-5 w-40 rounded-control" />
            <Skeleton className="h-4 w-56 max-w-full rounded-control" />
            <Skeleton className="h-[200px] w-full rounded-control" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function OverviewSkeleton() {
  return (
    <div data-analytics-skeleton="" className="flex flex-col gap-4">
      <Loading />
      <ProgressSkeleton />
      <Cards n={4} />
      <div className="flex flex-col rounded-card border border-border bg-surface">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="flex h-12 items-center gap-6 border-b border-border px-3 last:border-0">
            <Skeleton className="h-4 w-40 rounded-control" />
            <Skeleton className="ml-auto h-4 w-10 rounded-control" />
            <Skeleton className="h-4 w-10 rounded-control max-md:hidden" />
            <Skeleton className="h-4 w-10 rounded-control max-md:hidden" />
          </div>
        ))}
      </div>
    </div>
  );
}
