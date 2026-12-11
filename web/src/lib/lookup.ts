"use client";

// The lookup cache (spec §5.10, §5.0.5; ruling F10): tasks that are not in the
// project store (archived ones, intake requests, a key typed into the URL) are
// read through TanStack Query, never written into ProjectSync. One cache family,
// ["lookup", …]:
//  - by key, lookupQueryKey(key) (lib/search.ts, shared with the palette's
//    "Terakhir dibuka"): GET /api/items/lookup?key=, any visible project;
//  - by id, lookupIdQueryKey(id): GET /api/items/{id}, for a relation end or a
//    parent of the project on screen (only the id is known there). Each answer
//    is also filed under its key.
// Copies go stale when the server's copy changes: useLookupInvalidation marks
// every entry of an id that an applied event touches (and all of the project's
// on a new snapshot); the panel's own lookup always asks again when it starts
// showing a key (a task that just left the board must not show an old copy).

import { useQueries, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { ApiError, apiFetch } from "./api";
import { fetchLookup, isItemKey, lookupQueryKey, SEARCH_TIMEOUT_MS, type LookupResult, type ProjectRef } from "./search";
import type { ProjectSync, SyncEvent } from "./sync/ProjectSync";
import type { Item, ItemFull, Relation } from "./types";

export type { LookupResult } from "./search";

/** Lookups share the api's 60/min limit with the palette: a fresh answer is reused for this long. */
export const LOOKUP_STALE_MS = 30_000;
/** By-id answers (not rate limited, but one request per off-board end): kept longer, made stale by events. */
export const LOOKUP_BY_ID_STALE_MS = 5 * 60_000;

/**
 * The most off-board ends one Relasi section resolves by id (one GET each).
 * Ends past it show "…" until another one leaves the list.
 */
export const LOOKUP_BY_ID_MAX = 20;

/** A key that is not a task, deleted, or of a project the user cannot see (the api answers all alike). */
export const NOT_FOUND = "Task tidak ditemukan.";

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
 * `fresh` (the item panel): a cached copy is not trusted; the key is asked
 * again each time this hook starts on it, and reads "loading" until then.
 */
export function useItemLookup(key: string | null, { fresh = false }: { fresh?: boolean } = {}): LookupState {
  const valid = key !== null && isItemKey(key);
  const q = useQuery({
    queryKey: lookupQueryKey(valid ? key : ""),
    queryFn: ({ signal }) => lookupKey(key!, signal),
    enabled: valid,
    staleTime: fresh ? 0 : LOOKUP_STALE_MS,
    retry: (n, err) => !notFound(err) && !(err instanceof ApiError && err.status === 429) && n < 1,
    refetchOnWindowFocus: false,
  });
  const retry = q.refetch;
  const settled = !fresh || q.isFetchedAfterMount;
  return useMemo((): LookupState => {
    const again = () => void retry();
    if (key === null) return { status: "idle", retry: again };
    if (!valid) return { status: "missing", retry: again };
    if (!settled) return { status: "loading", retry: again };
    if (q.data && !q.isError) return { status: "found", data: q.data, retry: again };
    if (q.isError) return notFound(q.error) ? { status: "missing", retry: again } : { status: "error", error: q.error instanceof ApiError ? q.error.message : "Gagal memuat task.", retry: again };
    return { status: "loading", retry: again };
  }, [key, valid, settled, q.data, q.isError, q.error, retry]);
}

/**
 * GET /api/items/{id} as a lookup answer of `project`; also filed under the
 * item's key. Invariant: `id` comes from the project on screen (a relation or
 * a parent_id in its store), and relations and parents never cross projects,
 * so `project` is the item's own project. The api still checks visibility.
 */
async function fetchById(qc: QueryClient, id: string, project: ProjectRef): Promise<LookupResult> {
  const d = await apiFetch<{ item: ItemFull }>(`/api/items/${encodeURIComponent(id)}`, { timeoutMs: SEARCH_TIMEOUT_MS });
  const res: LookupResult = { item: d.item, project };
  qc.setQueryData(lookupQueryKey(d.item.key), res);
  return res;
}

/**
 * Items of the project on screen that are not in its store (a relation's other
 * end, a sub-task's parent), by id. The map holds the ones resolved so far;
 * an id that fails (deleted meanwhile) is simply absent. Only the first
 * LOOKUP_BY_ID_MAX ids are asked for.
 */
export function useItemsById(ids: readonly string[], project: ProjectRef): Map<string, Item> {
  const qc = useQueryClient();
  return useQueries({
    queries: ids.slice(0, LOOKUP_BY_ID_MAX).map((id) => ({
      queryKey: lookupIdQueryKey(id),
      queryFn: () => fetchById(qc, id, project),
      staleTime: LOOKUP_BY_ID_STALE_MS,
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
    staleTime: LOOKUP_BY_ID_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return { item: q.data?.item, failed: q.isError };
}

/** This item's copy in the lookup cache (any entry of it), or undefined. */
export function lookupItem(qc: QueryClient, id: string): Item | undefined {
  for (const q of qc.getQueryCache().findAll({ queryKey: ["lookup"] })) {
    const data = q.state.data as LookupResult | undefined;
    if (data?.item.id === id) return data.item;
  }
  return undefined;
}

/** The lookup cache's entries (by key and by id) that hold the item `id`. */
const entriesOf = (id: string) => (q: { queryKey: readonly unknown[]; state: { data: unknown } }) =>
  q.queryKey[0] === "lookup" && (q.state.data as LookupResult | undefined)?.item.id === id;

/**
 * Stops a lookup of the item `id` in flight, so its older answer cannot land over an optimistic write.
 * null when none runs (the caller then writes at once, in the same tick).
 */
export function cancelLookups(qc: QueryClient, id: string): Promise<void> | null {
  return qc.isFetching({ predicate: entriesOf(id) }) > 0 ? qc.cancelQueries({ predicate: entriesOf(id) }) : null;
}

/**
 * Rewrites every lookup entry of the item `id` (by key and by id): a save on a
 * task that only the lookup cache holds (a declined request) shows at once,
 * like the store's optimistic patch, until the echo makes the entries stale.
 */
export function patchLookups(qc: QueryClient, id: string, update: (item: Item) => Item): void {
  for (const q of qc.getQueryCache().findAll({ queryKey: ["lookup"] })) {
    const data = q.state.data as LookupResult | undefined;
    // The update spreads the copy: the full item's own fields (description) stay.
    if (data?.item.id === id) qc.setQueryData<LookupResult>(q.queryKey, { ...data, item: update(data.item) as ItemFull });
  }
}

/** The item ids an event changes the server copy of (relation.deleted carries only its own id; lookup DTOs hold no relations). */
export function lookupIdsOf(e: SyncEvent): string[] {
  const p = e.payload as { id?: unknown } | null;
  if (e.type.startsWith("item.") || e.type.startsWith("intake.")) return typeof p?.id === "string" ? [p.id] : [];
  if (e.type === "relation.created") {
    const r = e.payload as Partial<Relation> | null;
    return [r?.from_item_id, r?.to_item_id].filter((x): x is string => typeof x === "string");
  }
  return [];
}

/**
 * Marks stale every lookup entry (by key or by id) of these items, or of the
 * whole project (another project's entries, by key or by id, are left alone;
 * a by-id entry that has no answer yet is taken as this project's).
 */
export function invalidateLookups(qc: QueryClient, which: { ids: ReadonlySet<string> } | { projectId: string }): void {
  void qc.invalidateQueries({
    predicate: (q) => {
      if (q.queryKey[0] !== "lookup") return false;
      const data = q.state.data as LookupResult | undefined;
      // A by-id entry without data (it failed) is of the project on screen too (see fetchById): ask it again.
      if ("projectId" in which) return data ? data.project.id === which.projectId : q.queryKey[1] === "id";
      const id = data?.item.id ?? (q.queryKey[1] === "id" ? String(q.queryKey[2]) : undefined);
      return id !== undefined && which.ids.has(id);
    },
  });
}

/** Keeps the lookup cache honest for one project: events touching an item, and a new snapshot, make its copies stale. */
export function useLookupInvalidation(sync: ProjectSync): void {
  const qc = useQueryClient();
  useEffect(
    () =>
      sync.onApplied((e) => {
        if (e === null) return invalidateLookups(qc, { projectId: sync.projectId });
        const ids = lookupIdsOf(e);
        if (ids.length > 0) invalidateLookups(qc, { ids: new Set(ids) });
      }),
    [sync, qc],
  );
}
