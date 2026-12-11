import Link from "next/link";
import { cn } from "@/components/ui/cn";
import { cycleRangeText, progressText, type CycleProgress } from "@/lib/cycles";
import type { Cycle } from "@/lib/types";

export type ProgressState = { status: "loading" } | { status: "error" } | { status: "ready"; progress: CycleProgress | undefined };

/**
 * One cycle on /cycles (spec §5.7): "Sprint 12", "14–27 Des · sisa 4 hari",
 * the goal, and the bar "18 dari 30 poin selesai" from GET /progress (an
 * ended cycle reports its last day). The whole card links to the cycle.
 */
export function CycleCard({ cycle, href, today, progress }: { cycle: Cycle; href: string; today: string; progress: ProgressState }) {
  const p = progress.status === "ready" ? progress.progress : undefined;
  const share = p && p.scope > 0 ? Math.min(1, Math.max(0, p.done / p.scope)) : 0;
  return (
    <Link
      href={href}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card transition-colors duration-150 ease-out hover:border-border-strong"
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-lg font-semibold text-text">{cycle.name}</span>
        <span className="text-sm text-muted">{cycleRangeText(cycle, today)}</span>
      </span>
      {cycle.goal && <span className="line-clamp-2 text-sm text-text">{cycle.goal}</span>}
      <span className="mt-auto flex flex-col gap-1.5">
        <span aria-hidden className="block h-2 overflow-hidden rounded-chip bg-border">
          <span className={cn("block h-full rounded-chip bg-accent", share === 0 && "hidden")} style={{ width: `${share * 100}%` }} />
        </span>
        <span className="text-sm text-muted tabular-nums">
          {progress.status === "loading" ? "Memuat progres…" : progress.status === "error" ? "Progres tidak bisa dimuat." : progressText(p ?? { metric: "count", scope: 0, done: 0 })}
        </span>
      </span>
    </Link>
  );
}

/** A grey card the size of a CycleCard while the project loads. */
export function CycleCardSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card">
      <span className="h-5 w-28 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
      <span className="h-4 w-40 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
      <span className="mt-2 h-2 w-full animate-pulse rounded-chip bg-muted/20 motion-reduce:animate-none" />
      <span className="h-4 w-32 animate-pulse rounded-control bg-muted/20 motion-reduce:animate-none" />
    </div>
  );
}

/** A centred notice: the cycle pages' failed, missing and unavailable states. */
export function CycleNotice({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <section className="mx-auto flex w-full max-w-md flex-col items-center gap-3 rounded-card border border-border bg-surface px-6 py-8 text-center shadow-card">
      <h2 className="text-lg font-bold">{title}</h2>
      {children}
    </section>
  );
}
