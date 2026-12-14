import { progressPercent, progressText } from "@/lib/progress";
import { cn } from "./cn";

/**
 * The bar of done tasks. It never stands alone: the caller writes progressText beside it (not colour-only).
 * `label` is its accessible name. Without tasks there is nothing to measure: an empty, unnamed track.
 */
export function ProgressBar({ done, total, label, className }: { done: number; total: number; label: string; className?: string }) {
  const percent = progressPercent(done, total);
  const measured = percent === null ? { "aria-hidden": true } : { role: "progressbar", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": percent, "aria-valuetext": progressText(done, total) };
  return (
    <span {...measured} className={cn("block h-2 overflow-hidden rounded-chip bg-border", className)}>
      <span className={cn("block h-full rounded-chip bg-accent", !done && "hidden")} style={{ width: `${total > 0 ? Math.min(100, (done / total) * 100) : 0}%` }} />
    </span>
  );
}
