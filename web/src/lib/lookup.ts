"use client";

// The lookup cache (spec §5.10, §5.0.5; ruling F10): tasks that are not in the
// project store (archived ones, intake requests, a key typed into the URL) are
// read through TanStack Query, never written into ProjectSync. One cache family,
// ["lookup", …]:
//  - by key, lookupQueryKey(key) (lib/search.ts, shared with the palette's
//    "Terakhir dibuka"): GET /api/items/lookup?key=, any visible project;
//  - by id, lookupIdQueryKey(id): GET /api/items/{id}, for a relation end or a
//    parent of the project on screen (only the id is known there). Each answer
//    is also filed under its key, so a later open of that key costs nothing.

import { useQueries, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { ApiError, apiFetch } from "./api";
import { fetchLookup, isItemKey, lookupQueryKey, SEARCH_TIMEOUT_MS, type LookupResult, type ProjectRef } from "./search";
import type { Item, ItemFull } from "./types";

export type { LookupResult } from "./search";

/** Lookups share the api's 60/min limit with the palette: a fresh answer is reused for this long. */
export const LOOKUP_STALE_MS = 30_000;

/** The by-id entries of the lookup cache (see the file comment). */
export const lookupIdQueryKey = (id: string) => ["lookup", "id", id] as const;

/** GET /api/items/lookup?key=KEY: the item in any state and its project; ApiError 404 when missing or not visible. */
export function lookupKey(key: string, signal?: AbortSignal): Promise<LookupResult> {
  return fetchLookup(key, signal);
}

export type LookupState =
  | { status: "idle" | "loading"; data?: undefined; error?: undefined; retry: () => void }
  | { status: "found"; data: LookupResult; error?: undefined; retry: () => void }
  | { status: "missing"; data?: undefined; error?: undefined; retry: () => void }
  | { status: "error"; data?: undefined; error: string; retry: () => void };

const notFound = (err: unknown) => err instanceof ApiError && err.status === 404;

/**
 * One key through the lookup cache. null asks nothing ("idle"); a string that
 * is not a key reads as missing without a request. 404 (missing, deleted or
 * not visible, the api answers all alike) is "missing" and never retried.
 */
export function useItemLookup(key: string | null): LookupState {
  const valid = key !== null && isItemKey(key);
  const q = useQuery({
    queryKey: lookupQueryKey(valid ? key : ""),
    queryFn: ({ signal }) => lookupKey(key!, signal),
    enabled: valid,
    staleTime: LOOKUP_STALE_MS,
    retry: (n, err) => !notFound(err) && !(err instanceof ApiError && err.status === 429) && n < 1,
    refetchOnWindowFocus: false,
  });
  const retry = q.refetch;
  return useMemo((): LookupState => {
    const again = () => void retry();
    if (key === null) return { status: "idle", retry: again };
    if (!valid) return { status: "missing", retry: again };
    if (q.data) return { status: "found", data: q.data, retry: again };
    if (q.isError) return notFound(q.error) ? { status: "missing", retry: again } : { status: "error", error: q.error instanceof ApiError ? q.error.message : "Gagal memuat task.", retry: again };
    return { status: "loading", retry: again };
  }, [key, valid, q.data, q.isError, q.error, retry]);
}

/** GET /api/items/{id} as a lookup answer of `project`; also filed under the item's key. */
async function fetchById(qc: QueryClient, id: string, project: ProjectRef): Promise<LookupResult> {
  const d = await apiFetch<{ item: ItemFull }>(`/api/items/${encodeURIComponent(id)}`, { timeoutMs: SEARCH_TIMEOUT_MS });
  const res: LookupResult = { item: d.item, project };
  qc.setQueryData(lookupQueryKey(d.item.key), res);
  return res;
}

/**
 * Items of the project on screen that are not in its store (a relation's other
 * end, a sub-task's parent), by id. The map holds the ones resolved so far;
 * an id that fails (deleted meanwhile) is simply absent.
 */
export function useItemsById(ids: readonly string[], project: ProjectRef): Map<string, Item> {
  const qc = useQueryClient();
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: lookupIdQueryKey(id),
      queryFn: () => fetchById(qc, id, project),
      staleTime: LOOKUP_STALE_MS,
      retry: false,
      refetchOnWindowFocus: false,
    })),
    combine: resolvedItems,
  });
}

/** useQueries' combine (module level, so the map is rebuilt only when an answer changes). */
function resolvedItems(results: UseQueryResult<LookupResult>[]): Map<string, Item> {
  const out = new Map<string, Item>();
  for (const r of results) if (r.data) out.set(r.data.item.id, r.data.item);
  return out;
}

/** One by-id item (a sub-task's parent off the board): the item, whether it failed. */
export function useItemById(id: string | null, project: ProjectRef): { item: Item | undefined; failed: boolean } {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: lookupIdQueryKey(id ?? ""),
    queryFn: () => fetchById(qc, id!, project),
    enabled: id !== null,
    staleTime: LOOKUP_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return { item: q.data?.item, failed: q.isError };
}
