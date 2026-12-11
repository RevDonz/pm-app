"use client";

import { EyeOff } from "lucide-react";
import { useRef } from "react";
import { cn } from "@/components/ui/cn";

/** The element around a quick add and its notice (Column, ListView), so "Hapus filter" can put the focus back in that input. */
const QUICK_ADD_HOST = "[data-quick-add-host]";

export interface HiddenCreatedNoticeProps {
  /** The new task's key, e.g. "BIL-143". */
  itemKey: string;
  onClearFilter: () => void;
  onOpen: () => void;
  className?: string;
}

/** The sentence, shown here and read out by the page's live region (see the page). */
export const hiddenCreatedText = (key: string) => `${key} dibuat, tapi tersembunyi oleh filter.`;

/**
 * Under a quick add (spec §5.7): the task just created does not match the
 * active filter, so it is not on screen. A toast would not do (none for one's
 * own actions, and it has no buttons); the page clears this on the next quick
 * add. The box itself is not a live region: the page keeps one always-mounted
 * status line, which screen readers announce reliably.
 */
export function HiddenCreatedNotice({ itemKey, onClearFilter, onOpen, className }: HiddenCreatedNoticeProps) {
  const root = useRef<HTMLDivElement>(null);
  const action = "inline-flex min-h-11 items-center rounded-control px-2 text-sm font-semibold text-accent-text hover:bg-accent/10 md:min-h-8";
  return (
    <div
      ref={root}
      data-testid="hidden-created"
      className={cn("flex flex-col gap-1 rounded-control border border-border bg-surface px-3 py-2 text-sm shadow-card", className)}
    >
      <p className="flex items-start gap-2">
        <EyeOff aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
        <span>
          <span className="font-semibold">{itemKey}</span> dibuat, tapi tersembunyi oleh filter.
        </span>
      </p>
      <span className="flex flex-wrap gap-1 pl-6">
        <button
          type="button"
          onClick={() => {
            // This box goes away with the filter: the focus goes back to the quick add, not to the page.
            const input = root.current?.closest(QUICK_ADD_HOST)?.querySelector<HTMLInputElement>("input");
            onClearFilter();
            input?.focus();
          }}
          className={action}
        >
          Hapus filter
        </button>
        <button type="button" onClick={onOpen} className={action}>
          Buka task
        </button>
      </span>
    </div>
  );
}
