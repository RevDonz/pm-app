// Client of GET /api/search and GET /api/items/lookup (api/internal/search,
// spec §5.10). Both answer only what the session user may see: visibility is
// decided in the api's SQL, never here.

import { apiFetch } from "./api";
import type { ItemFull, SearchProjectRef, SearchResult, Segment } from "./types";

export type SearchScope = "active" | "archived" | "intake";
export type ProjectRef = SearchProjectRef;

/** The api's cap on q (search.MaxQueryRunes), counted in code points. */
export const MAX_QUERY_CHARS = 200;
/** The api's default and the palette's cap on task rows. */
export const SEARCH_LIMIT = 20;
/** Give up on a search after this long (the api itself stops at 3 s with 503 search_timeout). */
export const SEARCH_TIMEOUT_MS = 8_000;

/** The api's cap on pages (search.PageLimit); `limit` is for tasks only. */
export const PAGE_SEARCH_LIMIT = 5;

/** search.PageHit: a page found by its title or its content. */
export interface PageSearchHit {
  /** title "" is shown as "Tanpa judul". */
  page: { id: string; title: string; project_id: string };
  project: ProjectRef;
  match: "title" | "content";
  /** null for a title match. */
  snippet: Segment[] | null;
}

export interface SearchAnswer {
  results: SearchResult[];
  /** Empty when nothing matches, when the api skipped them (too slow), and from an api without pages. */
  pages: PageSearchHit[];
}

/**
 * GET /api/search. q is trimmed here as on the server; an empty q never
 * leaves the browser (the api would answer 422). Errors are ApiError; an
 * abort through `signal` rejects with the AbortError.
 */
export async function searchItems(o: {
  q: string;
  projectId?: string;
  scope?: SearchScope;
  limit?: number;
  signal?: AbortSignal;
}): Promise<SearchAnswer> {
  const q = o.q.trim();
  if (q === "") return { results: [], pages: [] };
  const params = new URLSearchParams({ q });
  if (o.projectId) params.set("project_id", o.projectId);
  if (o.scope && o.scope !== "active") params.set("scope", o.scope);
  if (o.limit !== undefined) params.set("limit", String(o.limit));
  const body = await apiFetch<{ results: SearchResult[] | null; pages?: PageSearchHit[] | null }>(`/api/search?${params}`, { signal: o.signal, timeoutMs: SEARCH_TIMEOUT_MS });
  return { results: body.results ?? [], pages: (body.pages ?? []).slice(0, PAGE_SEARCH_LIMIT) };
}

/** What GET /api/items/lookup answers for a visible key. */
export interface LookupResult {
  item: ItemFull;
  project: ProjectRef;
}

/** "BIL-142": a project key (letter, then 1–9 letters or digits) and a number. */
const KEY_RE = /^[A-Za-z][A-Za-z0-9]{1,9}-\d{1,9}$/;

export function isItemKey(s: string): boolean {
  return KEY_RE.test(s);
}

/** TanStack Query key of one lookup (shared with the panel's lookup cache). */
export const lookupQueryKey = (key: string) => ["lookup", key.toUpperCase()] as const;

/**
 * GET /api/items/lookup?key=: the item (any state: archived, intake) and its
 * project, or ApiError 404 item_not_found for a missing, deleted or invisible
 * key (the api answers all three alike).
 */
export function fetchLookup(key: string, signal?: AbortSignal): Promise<LookupResult> {
  return apiFetch<LookupResult>(`/api/items/lookup?key=${encodeURIComponent(key.toUpperCase())}`, { signal, timeoutMs: SEARCH_TIMEOUT_MS });
}
