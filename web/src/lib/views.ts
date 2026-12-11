// Saved views (spec §5.9): a named filter, Papan/Daftar layout and List sort.
// Shared views live in the project's store (snapshot + view.* events);
// personal ones only behind REST, cached under ["views", projectId,
// "personal"] and refetched on views_changed and on every reconnect
// (lib/sync/socket.ts). The view in use is `sv=<id>` in the URL, next to the
// filter params (lib/filter.ts), `view=` and `sort=`.

"use client";

import { useQuery } from "@tanstack/react-query";
import { apiFetch, newMutationId } from "./api";
import {
  ASSIGNEE_ME,
  ASSIGNEE_NONE,
  CYCLE_CURRENT,
  EMPTY_FILTER,
  FILTER_NONE,
  filterFromSearch,
  filterToSearch,
  normalizeFilter,
  sameFilterIgnoringOrder,
  type FilterSpecV1,
} from "./filter";
import type { SavedView, ViewSort } from "./types";

/** The URL param of the view in use. */
export const SV_PARAM = "sv";
/** The List sort: `sort=due` (ascending) or `sort=-due` (descending). */
export const SORT_PARAM = "sort";

/** Sort keys a view may store (api/internal/views sortKeys). */
export const VIEW_SORT_KEYS = ["key", "title", "status", "priority", "assignees", "due", "start", "estimate", "created_at", "updated_at"] as const;
export type ViewSortKey = (typeof VIEW_SORT_KEYS)[number];

/** api/internal/views limits. */
export const MAX_VIEWS = 50;
export const MAX_VIEW_NAME = 60;
export const MAX_VIEW_FILTER_BYTES = 8 << 10;

export const VIEW_DELETED_NOTICE = "Tampilan ini sudah dihapus.";

export const personalViewsKey = (projectId: string) => ["views", projectId, "personal"] as const;

/** The user's personal views of a project (GET /api/projects/{id}/views?scope=personal). */
export function usePersonalViews(projectId: string, enabled = true) {
  return useQuery({
    queryKey: personalViewsKey(projectId),
    queryFn: async () => (await apiFetch<{ views: SavedView[] }>(`/api/projects/${encodeURIComponent(projectId)}/views?scope=personal`)).views,
    enabled,
    staleTime: 30_000,
    retry: 1,
  });
}

// --- URL ---------------------------------------------------------------------

/** `sort=due` / `sort=-due` → the sort; anything else is no sort. */
export function sortFromSearch(params: URLSearchParams): ViewSort | null {
  const raw = params.get(SORT_PARAM)?.trim() ?? "";
  const desc = raw.startsWith("-");
  const key = desc ? raw.slice(1) : raw;
  return (VIEW_SORT_KEYS as readonly string[]).includes(key) ? { key, dir: desc ? "desc" : "asc" } : null;
}

export function sortParam(sort: ViewSort | null | undefined): string {
  if (!sort || !(VIEW_SORT_KEYS as readonly string[]).includes(sort.key)) return "";
  return sort.dir === "desc" ? `-${sort.key}` : sort.key;
}

/** A copy of `base` with the sort param set (or removed for no sort). */
export function withSort(base: URLSearchParams, sort: ViewSort | null): URLSearchParams {
  const out = new URLSearchParams(base);
  const p = sortParam(sort);
  if (p) out.set(SORT_PARAM, p);
  else out.delete(SORT_PARAM);
  return out;
}

/** The view's filter as matches() reads it; a filter of another version applies as no filter. */
export function viewFilter(v: SavedView): FilterSpecV1 {
  return normalizeFilter(v.filter) ?? EMPTY_FILTER;
}

/** `base` with the view applied: its filter params, `sv=<id>`, `view=<layout>` and its sort; other params (item) stay. */
export function viewToSearch(v: SavedView, base: URLSearchParams): URLSearchParams {
  const out = withSort(filterToSearch(viewFilter(v), base), v.sort ?? null);
  out.set(SV_PARAM, v.id);
  out.set("view", v.layout);
  return out;
}

/** "Semua task": no view, no filter, no sort; the layout and the open task stay. */
export function allTasksSearch(current: URLSearchParams): URLSearchParams {
  const out = withSort(filterToSearch(EMPTY_FILTER, current), null);
  out.delete(SV_PARAM);
  return out;
}

const trimmedQ = (s: FilterSpecV1): FilterSpecV1 => ({ v: 1, filters: { ...s.filters, q: (s.filters.q ?? "").trim() } });

/** The URL no longer shows `v` as saved: another filter (order inside a field aside), sort, or Papan/Daftar. */
export function isViewModified(v: SavedView, current: URLSearchParams): boolean {
  if (!sameFilterIgnoringOrder(trimmedQ(viewFilter(v)), trimmedQ(filterFromSearch(current)))) return true;
  if ((current.get("view") ?? "") !== v.layout) return true;
  return sortParam(sortFromSearch(current)) !== sortParam(v.sort ?? null);
}

/**
 * The view `svId` names, among the shared ones, the personal ones and the
 * copies from this tab's own mutation answers (`recent`, newer until the
 * store or the refetch catches up). `missing`: it is gone (deleted elsewhere,
 * or a stale link); only once the personal views have loaded, so a slow or
 * failed fetch never drops the user's view.
 */
export function resolveActiveView(
  svId: string | null,
  shared: Iterable<SavedView>,
  personal: SavedView[] | undefined,
  personalLoaded: boolean,
  recent: Iterable<SavedView> = [],
): { view: SavedView | null; missing: boolean } {
  if (!svId) return { view: null, missing: false };
  let found: SavedView | null = null;
  for (const v of [...shared, ...(personal ?? []), ...recent]) {
    if (v.id === svId && (!found || v.version > found.version)) found = v;
  }
  if (found) return { view: found, missing: false };
  return { view: null, missing: personalLoaded };
}

// --- Saving ------------------------------------------------------------------

/** Ids the project knows (all canonical lowercase uuids, as the api sends them). */
export interface KnownIds {
  members: ReadonlySet<string>;
  labels: ReadonlySet<string>;
  statuses: ReadonlySet<string>;
  cycles: ReadonlySet<string>;
  modules: ReadonlySet<string>;
}

/**
 * The filter as the api's Parse and Validate accept it (else 422
 * invalid_filter): only ids the project knows (a Fase 1.1 link may hold
 * "saya", an uppercase uuid or a deleted label), the special words of each
 * field, q trimmed; Fase 2 lists left out when empty. `dropped` counts the
 * values taken out.
 */
export function sanitizeForSave(spec: FilterSpecV1, known: KnownIds): { spec: FilterSpecV1; dropped: number } {
  const f = spec.filters;
  let dropped = 0;
  const keep = (values: readonly string[] | undefined, ok: (v: string) => boolean) => {
    const out = (values ?? []).filter(ok);
    dropped += (values?.length ?? 0) - out.length;
    return out;
  };
  const out: FilterSpecV1["filters"] = {
    assignee_ids: keep(f.assignee_ids, (v) => v === ASSIGNEE_ME || v === ASSIGNEE_NONE || known.members.has(v)),
    label_ids: keep(f.label_ids, (v) => known.labels.has(v)),
    type: [...(f.type ?? [])],
    priority: [...(f.priority ?? [])],
    q: (f.q ?? "").trim(),
  };
  const statuses = keep(f.status_ids, (v) => known.statuses.has(v));
  if (statuses.length) out.status_ids = statuses;
  if (f.categories?.length) out.categories = [...f.categories];
  const cycles = keep(f.cycle_ids, (v) => v === CYCLE_CURRENT || v === FILTER_NONE || known.cycles.has(v));
  if (cycles.length) out.cycle_ids = cycles;
  const modules = keep(f.module_ids, (v) => v === FILTER_NONE || known.modules.has(v));
  if (modules.length) out.module_ids = modules;
  if (f.due) out.due = { ...f.due };
  if (f.start) out.start = { ...f.start };
  if (f.requester === "with" || f.requester === "without") out.requester = f.requester;
  return { spec: { v: 1, filters: out }, dropped };
}

/** UTF-8 size of the spec as JSON, close to the api's stored canonical form (capped at 8 KB). */
export function filterBytes(spec: FilterSpecV1): number {
  return new TextEncoder().encode(JSON.stringify(spec)).length;
}

export interface ViewInput {
  name: string;
  scope: "personal" | "shared";
  filter: FilterSpecV1;
  layout: "board" | "list";
  sort: ViewSort | null;
}

export async function createView(projectId: string, input: ViewInput): Promise<SavedView> {
  const res = await apiFetch<{ view: SavedView }>(`/api/projects/${encodeURIComponent(projectId)}/views`, {
    method: "POST",
    json: input,
    mutationId: newMutationId(),
  });
  return res.view;
}

export async function patchView(id: string, patch: Partial<Pick<ViewInput, "name" | "filter" | "layout" | "sort">>): Promise<SavedView> {
  const res = await apiFetch<{ view: SavedView }>(`/api/views/${encodeURIComponent(id)}`, { method: "PATCH", json: patch, mutationId: newMutationId() });
  return res.view;
}

export async function deleteView(id: string): Promise<void> {
  await apiFetch<void>(`/api/views/${encodeURIComponent(id)}`, { method: "DELETE", mutationId: newMutationId() });
}
