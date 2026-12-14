"use client";

import { useState } from "react";

const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * `fresh` with the previous array of every day whose tasks are the same objects in the same order: a change
 * to one task renders the cell of its day only (the cells are memoised on their array).
 */
export function useStableDays<T>(fresh: ReadonlyMap<string, readonly T[]>): ReadonlyMap<string, readonly T[]> {
  const [kept, setKept] = useState(fresh);
  if (fresh === kept) return kept;
  let changed = fresh.size !== kept.size;
  const next = new Map<string, readonly T[]>();
  for (const [day, list] of fresh) {
    const old = kept.get(day);
    const keep = old !== undefined && same(old, list);
    next.set(day, keep ? old : list);
    if (!keep) changed = true;
  }
  if (!changed) return kept;
  setKept(next);
  return next;
}
