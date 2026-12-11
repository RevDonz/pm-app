"use client";

import { useCallback, useState } from "react";
import { columnPage, isCappedCategory } from "@/lib/board";
import type { Item, StatusCategory } from "@/lib/types";
import { isTempItem } from "./useCreateItem";

/** A quick add's card is pinned by its column and sort key: the server's copy (another id) keeps both. */
const placeKey = (it: Pick<Item, "status_id" | "sort_key">) => `${it.status_id}\u0000${it.sort_key}`;

/**
 * How many cards each column renders (see visibleCards), and which cards an
 * open column renders beyond that page because the user just put them there.
 *
 * - A column starts at its page (columnPage: 50 for Done/Dibatalkan, 15 for an
 *   open column); `showMore` adds a page.
 * - `pin(itemId)`: a card dropped or moved ("Pindahkan ke…") into an open
 *   column stays rendered even when it lands past the page. Only that card is
 *   added, after the page in column order, not every card before it. Pinning
 *   before the move is accepted is harmless: a card that stays where it was
 *   is rendered there anyway.
 * - A quick add's temp card is always rendered, and its place is pinned so the
 *   server's copy (another id, same column and sort key) stays rendered too.
 * - A filter change (`filterKey`) starts every column over: first pages, no
 *   pins. Ticking or clearing a filter then mounts at most a page per column.
 */
export function useColumnPages(filterKey: string) {
  const [state, setState] = useState<{ key: string; limits: Record<string, number>; pins: ReadonlySet<string> }>(() => ({
    key: filterKey,
    limits: {},
    pins: new Set(),
  }));
  let current = state;
  if (state.key !== filterKey) {
    current = { key: filterKey, limits: {}, pins: new Set() };
    setState(current);
  }
  const { limits, pins } = current;

  const limitOf = useCallback((statusId: string, category: StatusCategory) => limits[statusId] ?? columnPage(category), [limits]);
  const showMore = useCallback(
    (statusId: string, category: StatusCategory) =>
      setState((s) => ({ ...s, limits: { ...s.limits, [statusId]: (s.limits[statusId] ?? columnPage(category)) + columnPage(category) } })),
    [],
  );
  const pin = useCallback((itemId: string) => setState((s) => (s.pins.has(itemId) ? s : { ...s, pins: new Set(s.pins).add(itemId) })), []);
  const isPinned = useCallback((it: Item) => isTempItem(it) || pins.has(it.id) || pins.has(placeKey(it)), [pins]);

  /**
   * Called while rendering with the columns' cards: pins the place of every
   * temp card in an open column (a state update during render, which React
   * applies before it commits).
   */
  const pinTemps = (byStatus: Map<string, Item[]>, categoryOf: (statusId: string) => StatusCategory | undefined) => {
    let add: string[] | null = null;
    for (const [statusId, list] of byStatus) {
      const c = categoryOf(statusId);
      if (!c || isCappedCategory(c)) continue;
      for (const it of list) if (isTempItem(it) && !pins.has(placeKey(it))) (add ??= []).push(placeKey(it));
    }
    if (add) setState((s) => ({ ...s, pins: new Set([...s.pins, ...add]) }));
  };

  return { limits, pins, limitOf, showMore, pin, isPinned, pinTemps };
}
