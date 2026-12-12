"use client";

import { compareInDay } from "@/lib/calendar";
import type { Item, StatusCategory } from "@/lib/types";
import { useMemo } from "react";
import { CalendarChip } from "./CalendarChip";

/** Rows rendered at most (spec §5.3): the filter narrows a longer list. */
export const MAX_NO_DUE = 500;

export interface NoDueListProps {
  /** The filtered tasks without a due date. */
  items: readonly Item[];
  categoryOf: (it: Item) => StatusCategory;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
}

/** The tasks without a due date, in a day's order (plan R18); a tap opens the task. */
export function NoDueList({ items, categoryOf, hrefFor, onOpen }: NoDueListProps) {
  const sorted = useMemo(() => [...items].sort(compareInDay(categoryOf)), [items, categoryOf]);
  if (sorted.length === 0) return <p className="py-6 text-center text-base text-muted">Semua task sudah punya tenggat.</p>;
  return (
    <>
      <ul aria-label="Task tanpa tenggat" className="flex flex-col gap-1.5">
        {sorted.slice(0, MAX_NO_DUE).map((it) => (
          <CalendarChip key={it.id} size="row" item={it} category={categoryOf(it)} overdue={false} href={hrefFor(it)} onOpen={onOpen} />
        ))}
      </ul>
      {sorted.length > MAX_NO_DUE && (
        <p className="pt-3 text-sm text-muted">
          {MAX_NO_DUE} dari {sorted.length} task ditampilkan. Persempit dengan filter.
        </p>
      )}
    </>
  );
}
