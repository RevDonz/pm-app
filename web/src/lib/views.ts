// Saved views (spec §5.9; Fase 3 §5.1): a named filter, one of the five layouts and the sort.
// Shared views live in the project's store (snapshot + view.* events);
// personal ones only behind REST, cached under ["views", projectId, meId,
// "personal"] and refetched on views_changed and on every reconnect
// (lib/sync/socket.ts invalidates the prefix ["views", projectId]). The view in use is `sv=<id>` in the URL, next to the
// filter params (lib/filter.ts), `view=` and `sort=`.

"use client";

import { isEnabledLayout, isLayout, type EnabledLayout, type Layout } from "./layouts";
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

/** The view in use was resolved earlier in this session and is gone now. */
export const VIEW_DELETED_NOTICE = "Tampilan ini sudah dihapus.";
/** An sv= id this session never resolved (a stale or foreign link): the same answer whatever the reason. */
export const VIEW_NOT_FOUND_NOTICE = "Tampilan tidak ditemukan.";

/** Personal views are the signed-in user's: the cache is scoped by user so another account in this tab never reads them. */
export const personalViewsKey = (projectId: string, meId: string) => ["views", projectId, meId, "personal"] as const;

/** The user's personal views of a project (GET /api/projects/{id}/views?scope=personal). */
export function usePersonalViews(projectId: string, meId: string, enabled = true) {
  return useQuery({
    queryKey: personalViewsKey(projectId, meId),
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

/** q trimmed, and without the fields the URL cannot carry (intake_states): what the URL and a view can be compared on. */
const comparable = (s: FilterSpecV1): FilterSpecV1 => {
  const filters = { ...s.filters };
  delete filters.intake_states;
  return { v: 1, filters: { ...filters, q: (filters.q ?? "").trim() } };
};

/** The layout the URL asks for: `view=` when it is one of the five, else the page's default (Daftar on phones, Papan above). */
export function layoutOf(current: Pick<URLSearchParams, "get">, defaultLayout: Layout): Layout {
  const asked = current.get("view");
  return isLayout(asked) ? asked : defaultLayout;
}

/** The layout the page renders: the asked one when it is enabled yet (R15), else the default. */
export function shownLayout(current: Pick<URLSearchParams, "get">, defaultLayout: EnabledLayout): EnabledLayout {
  const l = layoutOf(current, defaultLayout);
  return isEnabledLayout(l) ? l : defaultLayout;
}

/**
 * The URL no longer shows `v` as saved: another filter (each field compared
 * as a set: order and repeats aside), sort, or layout. Fields the URL cannot
 * carry (intake_states) and the layout-only params (cal=, gz=) are not
 * compared; a URL without `view=` shows `defaultLayout`.
 */
export function isViewModified(v: SavedView, current: URLSearchParams, defaultLayout: Layout = "board"): boolean {
  if (!sameFilterIgnoringOrder(comparable(viewFilter(v)), comparable(filterFromSearch(current)))) return true;
  if (layoutOf(current, defaultLayout) !== v.layout) return true;
  return sortParam(sortFromSearch(current)) !== sortParam(v.sort ?? null);
}

/** `spec` with the fields of `from`'s filter that the URL cannot carry (intake_states), so saving from the URL keeps them. */
export function withUrlLessFields(spec: FilterSpecV1, from: SavedView | null | undefined): FilterSpecV1 {
  const intake = from ? viewFilter(from).filters.intake_states : undefined;
  if (!intake?.length) return spec;
  return { v: 1, filters: { ...spec.filters, intake_states: [...intake] } };
}

/** The view's filter as the toolbar would save it: through the URL's whitelist and caps, plus its URL-less fields. */
export function viewSpecForSave(v: SavedView): FilterSpecV1 {
  return withUrlLessFields(filterFromSearch(viewToSearch(v, new URLSearchParams())), v);
}

/**
 * The view `svId` names, among the shared ones, the personal ones and the
 * copies from this tab's own mutation answers (`recent`, newer until the
 * store or the refetch catches up). `missing`: it is gone (deleted elsewhere,
 * or a stale link); only once the personal views have loaded, so a slow or
 * failed fetch never drops the user's view.
 */
/**
 * `recent` without the entries their source has caught up with: the store
 * (shared) or the personal views query holding that id at the same version
 * or newer. From then on the source alone says whether the view exists, so a
 * view deleted elsewhere is not kept alive by this tab's old answer.
 */
export function pruneRecent(recent: readonly SavedView[], shared: Iterable<SavedView>, personal: readonly SavedView[] | undefined): SavedView[] {
  if (recent.length === 0) return recent as SavedView[];
  const held = new Map<string, number>();
  for (const v of [...shared, ...(personal ?? [])]) held.set(v.id, Math.max(held.get(v.id) ?? -Infinity, v.version));
  return recent.filter((r) => !((held.get(r.id) ?? -Infinity) >= r.version));
}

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
  // Not in the URL, but a view written through the api may hold it (the Intake tab's states): kept, valid values only.
  const intake = keep(f.intake_states, (v) => (INTAKE_STATES as readonly string[]).includes(v));
  if (intake.length) out.intake_states = intake;
  return { spec: { v: 1, filters: out }, dropped };
}

/** api/internal/filter validate.go intakeStates. */
const INTAKE_STATES = ["pending", "snoozed", "declined"] as const;

/**
 * Size of the spec as the api stores it (Go's json.Marshal, capped at 8 KB):
 * UTF-8 JSON, where Go writes < > & and U+2028/U+2029 as \u00XX escapes of 6
 * bytes each (JSON.stringify keeps them as 1 and 3 bytes).
 */
export function filterBytes(spec: FilterSpecV1): number {
  const json = JSON.stringify(spec);
  let extra = 0;
  for (const ch of json) {
    if (ch === "<" || ch === ">" || ch === "&") extra += 5;
    else if (ch === "\u2028" || ch === "\u2029") extra += 3;
  }
  return new TextEncoder().encode(json).length + extra;
}

export interface ViewInput {
  name: string;
  scope: "personal" | "shared";
  filter: FilterSpecV1;
  layout: Layout;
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
