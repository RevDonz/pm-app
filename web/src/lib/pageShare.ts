// "Bagikan ke publik": the member calls that switch a page's public link, the
// one public read behind /s/{token}, and the pure parts of both screens.

import { ApiError, apiFetch, newMutationId } from "./api";
import type { SharedTask } from "./taskShare";
import type { Json } from "./types";

export interface PageShare {
  is_public: boolean;
  /** The full link while public, else null. */
  url: string | null;
  /** The sub-pages that go with the link. */
  subpages: ShareSubPage[];
}

export interface ShareSubPage {
  id: string;
  title: string;
  created_by: string | null;
  created_by_name: string | null;
}

/** All a public reader gets of a page: its title and its allow-listed document. */
export interface SharedPage {
  title: string;
  content: Json | null;
}

export interface SharedRoot extends SharedPage {
  subpages: { id: string; title: string }[];
}

const TIMEOUT_MS = 15_000;

const sharePath = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/share`;

export function fetchShare(pageId: string, signal?: AbortSignal): Promise<PageShare> {
  return apiFetch(sharePath(pageId), { signal, timeoutMs: TIMEOUT_MS });
}

/**
 * On (a new link, unless it is on already) or off (the link is dead at once). `confirmed`: the sub-pages the person
 * was shown; the api refuses to switch on while there is one they were not (see unconfirmed).
 */
export function setShare(pageId: string, on: boolean, confirmed: string[] = []): Promise<PageShare> {
  return apiFetch(sharePath(pageId), {
    method: on ? "POST" : "DELETE",
    ...(on && { json: { confirmed_subpage_ids: confirmed } }),
    mutationId: newMutationId(),
    timeoutMs: TIMEOUT_MS,
  });
}

/** The sub-pages to confirm when that is why switching on failed, else null. */
export function unconfirmed(err: unknown): ShareSubPage[] | null {
  if (!(err instanceof ApiError) || err.code !== "subpages_changed") return null;
  return (err.body as { subpages?: ShareSubPage[] }).subpages ?? null;
}

const publicPath = (token: string) => `/api/share/${encodeURIComponent(token)}`;

/** What a link opens: a page with its sub-pages, or a task (which says `kind`). */
export function fetchSharedRoot(token: string, signal?: AbortSignal): Promise<SharedRoot | SharedTask> {
  return apiFetch(publicPath(token), { signal, timeoutMs: TIMEOUT_MS });
}

export function fetchSharedSub(token: string, id: string, signal?: AbortSignal): Promise<SharedPage> {
  return apiFetch(`${publicPath(token)}/pages/${encodeURIComponent(id)}`, { signal, timeoutMs: TIMEOUT_MS });
}

/** Why a page can be read without logging in: its own link, its parent's (one level), or null. */
export function publicVia(page: { is_public?: boolean }, parent: { is_public?: boolean } | undefined): "self" | "parent" | null {
  if (page.is_public) return "self";
  return parent?.is_public ? "parent" : null;
}

/** `sub`: the page is a sub-page, which can have none of its own. */
export function shareWarning(subPages: number, sub: boolean): string {
  const base = "Siapa pun yang punya tautan ini bisa membacanya tanpa masuk";
  if (sub) return `${base}.`;
  const count = subPages > 0 ? `, termasuk ${subPages} sub-halaman` : "";
  return `${base}${count}. Sub-halaman yang ditambahkan nanti juga ikut terbaca.`;
}
