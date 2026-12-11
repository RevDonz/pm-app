// Description docs by (item id, description_rev). The store holds lean items
// only; the panel takes the doc from here before asking GET /api/items/{id}.
// One rev per item (the newest seen), bounded, least recently used first out.

import type { Json } from "./types";

const MAX_ITEMS = 200;

const cache = new Map<string, { rev: number; doc: Json | null }>();

/** The doc of `itemId` at exactly `rev`; undefined on a miss (null is an empty description). */
export function getCachedDescription(itemId: string, rev: number): Json | null | undefined {
  const hit = cache.get(itemId);
  if (!hit || hit.rev !== rev) return undefined;
  // Map order is insertion order: re-insert to mark it recently used.
  cache.delete(itemId);
  cache.set(itemId, hit);
  return hit.doc;
}

/** Remembers the doc of `itemId` at `rev`, unless a newer rev is already cached. */
export function setCachedDescription(itemId: string, rev: number, doc: Json | null): void {
  const cur = cache.get(itemId);
  if (cur && cur.rev > rev) return;
  cache.delete(itemId);
  cache.set(itemId, { rev, doc });
  while (cache.size > MAX_ITEMS) cache.delete(cache.keys().next().value as string);
}

/** Tests only. */
export function _resetDescriptionCacheForTests(): void {
  cache.clear();
}
