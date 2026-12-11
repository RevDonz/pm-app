"use client";

import { EyeOff } from "lucide-react";
import { cn } from "@/components/ui/cn";

export interface HiddenCreatedNoticeProps {
  /** The new task's key, e.g. "BIL-143". */
  itemKey: string;
  onClearFilter: () => void;
  onOpen: () => void;
  className?: string;
}

/**
 * Under a quick add (spec §5.7): the task just created does not match the
 * active filter, so it is not on screen. A toast would not do (none for one's
 * own actions, and it has no buttons); the page clears this on the next quick add.
 */
export function HiddenCreatedNotice({ itemKey, onClearFilter, onOpen, className }: HiddenCreatedNoticeProps) {
  const action =
    "inline-flex min-h-11 items-center rounded-control px-2 text-sm font-semibold text-accent-text hover:bg-accent/10 md:min-h-8";
  return (
    <div role="status" className={cn("flex flex-col gap-1 rounded-control border border-border bg-surface px-3 py-2 text-sm shadow-card", className)}>
      <p className="flex items-start gap-2">
        <EyeOff aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
        <span>
          <span className="font-semibold">{itemKey}</span> dibuat, tapi tersembunyi oleh filter.
        </span>
      </p>
      <span className="flex flex-wrap gap-1 pl-4">
        <button type="button" onClick={onClearFilter} className={action}>
          Hapus filter
        </button>
        <button type="button" onClick={onOpen} className={action}>
          Buka task
        </button>
      </span>
    </div>
  );
}
