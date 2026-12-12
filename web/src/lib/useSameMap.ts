"use client";

import { useState } from "react";
import { sameEntries } from "./filter";

/**
 * The previous Map for as long as `fresh` holds the same entries. ProjectSync makes new Maps on every publish
 * (a comment, someone else's change) and a filter makes one per keystroke: what is memoised on the Map keeps
 * its result when nothing in it changed.
 */
export function useSameMap<M extends ReadonlyMap<string, unknown>>(fresh: M): M {
  const [kept, setKept] = useState(fresh);
  if (fresh === kept || sameEntries(fresh, kept)) return kept;
  setKept(fresh);
  return fresh;
}
