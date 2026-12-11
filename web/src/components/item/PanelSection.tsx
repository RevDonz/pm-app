"use client";

import { ChevronRight, Plus } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "@/components/ui/cn";

export interface PanelSectionProps {
  title: string;
  /** Shown after the title: "Sub-task · 2/5", "Relasi · 3". */
  count?: string | number | null;
  open: boolean;
  onToggle: () => void;
  /**
   * Set while the section is empty: the whole section is one row "+ {label}"
   * (spec §5.2) instead of a header and a body.
   */
  emptyAction?: { label: string; onClick: () => void; disabled?: boolean } | null;
  /** Like emptyAction, but the caller renders the row (e.g. a popover trigger styled with EMPTY_ROW_CLASS). */
  emptyContent?: ReactNode;
  /**
   * Keep the body mounted while folded (default): drafts in it (a comment, a
   * sub-task being typed) survive folding. False remounts it on unfold.
   */
  keepMounted?: boolean;
  children?: ReactNode;
}

/**
 * A foldable section of the item panel below the description. The header is
 * a disclosure button (aria-expanded) inside the heading; the chevron turns
 * when open.
 */
/** The one-row "+ Tambah …" button of an empty section. */
export const EMPTY_ROW_CLASS = cn(
  "-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-2 rounded-control px-2 text-left text-sm font-semibold text-muted md:min-h-9",
  "transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:cursor-not-allowed disabled:opacity-60",
);

export function PanelSection({ title, count, open, onToggle, emptyAction, emptyContent, keepMounted = true, children }: PanelSectionProps) {
  const id = useId();
  const headId = `${id}-head`;
  const bodyId = `${id}-body`;
  const rendered = open || keepMounted;
  const shownCount = count === null || count === undefined || count === "" ? null : count;

  if (emptyAction || emptyContent) {
    return (
      <section aria-labelledby={headId} data-panel-section={title} className="-mb-3 border-t border-border pb-1 pt-2">
        <h3 id={headId} className="sr-only">
          {title}
        </h3>
        {emptyContent ??
          (emptyAction && (
            <button type="button" onClick={emptyAction.onClick} disabled={emptyAction.disabled} className={EMPTY_ROW_CLASS}>
              <Plus aria-hidden className="size-4" />
              {emptyAction.label}
            </button>
          ))}
      </section>
    );
  }

  return (
    // Folded: the panel's gap after it shrinks, so a run of folded headers reads as one list.
    <section aria-labelledby={headId} data-panel-section={title} className={cn("flex flex-col gap-2 border-t border-border pb-1 pt-2", !open && "-mb-3")}>
      <h3 className="text-sm font-semibold text-text">
        <button
          id={headId}
          type="button"
          aria-expanded={open}
          aria-controls={rendered ? bodyId : undefined}
          onClick={onToggle}
          className="-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-1 rounded-control px-2 text-left transition-colors duration-150 ease-out hover:bg-bg md:min-h-9"
        >
          <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-muted transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")} />
          <span>{title}</span>
          {shownCount !== null && (
            <>
              {" "}
              <span className="font-normal text-muted tabular-nums">· {shownCount}</span>
            </>
          )}
        </button>
      </h3>
      {rendered && (
        <div id={bodyId} hidden={!open} className="flex flex-col gap-3">
          {children}
        </div>
      )}
    </section>
  );
}
