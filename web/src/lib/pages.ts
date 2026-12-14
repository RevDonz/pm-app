// Pages ("Halaman", Fase 3 spec §5.6): the REST calls and the pure parts of the
// page list. The live metadata is in the project store (state.pages); content,
// trash and revisions only behind these calls.

import { relativeTime } from "./activity";
import { apiFetch, newMutationId } from "./api";
import { compareInstant } from "./instant";
import type { PresenceUser } from "./sync/socket";
import type { Project, Json, Member, PageMeta, TrashedPage } from "./types";
import { formatDayMonth, todayWIB } from "./wib";

// --- REST (spec §5.6.2). Writes take the caller's mutation id, the one its optimistic patch has in the store.

/** Where a page goes among the pages with the same parent: next to a sibling. Neither: last. */
export interface PagePosition {
  after_id?: string;
  before_id?: string;
}

/** A write without an answer for this long has failed (its optimistic change is undone). */
const WRITE_TIMEOUT_MS = 15_000;

/**
 * "Halaman umum": the pages outside any project live in one hidden project of
 * the api (projects.SystemID). It is in no list of projects, and the api sends
 * "" as its key in search hits and notifications.
 */
export const GENERAL_PROJECT: Project = {
  id: "00000000-0000-7000-8000-000000000001",
  key: "",
  name: "Halaman umum",
  emoji: "",
  is_private: false,
  created_at: "",
  archived_at: null,
};

/** "/p/KEY", or "" for the general pages: what "/pages" hangs under. */
export const projectBase = (projectKey: string) => (projectKey ? `/p/${encodeURIComponent(projectKey)}` : "");
/** Where the pages of a project are: the list, and `${pagesBase(key)}/${id}` for one of them. */
export const pagesBase = (projectKey: string) => `${projectBase(projectKey)}/pages`;

const pagePath = (id: string) => `/api/pages/${encodeURIComponent(id)}`;
const projectPages = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/pages`;

export async function createPage(projectId: string, body: { title?: string; parent_id?: string | null } & PagePosition, mutationId = newMutationId()): Promise<PageMeta> {
  return (await apiFetch<{ page: PageMeta }>(projectPages(projectId), { method: "POST", json: body, mutationId, timeoutMs: WRITE_TIMEOUT_MS })).page;
}

/** `parent_id: null` moves the page to the top level; a new parent without a position puts it last there. */
export async function patchPage(id: string, body: { title?: string; parent_id?: string | null } & PagePosition, mutationId = newMutationId()): Promise<PageMeta> {
  // keepalive: a title typed just before the tab closes still goes out.
  return (await apiFetch<{ page: PageMeta }>(pagePath(id), { method: "PATCH", json: body, mutationId, timeoutMs: WRITE_TIMEOUT_MS, keepalive: true })).page;
}

/** The deletes made in this tab, by mutation id, until then (ms): their events can come a moment after the answer. */
const deletesHere = new Map<string, number>();
const DELETE_ECHO_MS = 10_000;

/** Was this delete (without an id: some delete, a moment ago) made in this tab? Then the open page is being left anyway. */
export function deletedHere(mutationId?: string | null): boolean {
  for (const [id, until] of deletesHere) if (until < Date.now()) deletesHere.delete(id);
  return mutationId === undefined ? deletesHere.size > 0 : mutationId !== null && deletesHere.has(mutationId);
}

/** To the trash, with its sub-pages (creator or admin). */
export async function deletePage(id: string, mutationId = newMutationId()): Promise<void> {
  deletesHere.set(mutationId, Infinity);
  try {
    await apiFetch<void>(pagePath(id), { method: "DELETE", mutationId, timeoutMs: WRITE_TIMEOUT_MS });
    deletesHere.set(mutationId, Date.now() + DELETE_ECHO_MS);
  } catch (err) {
    deletesHere.delete(mutationId);
    throw err;
  }
}

/** Restores everything deleted together with it; `moved_to_top`: its parent is still in the trash. */
export async function restorePage(id: string, mutationId = newMutationId()): Promise<{ page: PageMeta; moved_to_top: boolean }> {
  return apiFetch(`${pagePath(id)}/restore`, { method: "POST", mutationId, timeoutMs: WRITE_TIMEOUT_MS });
}

/** The page with its stored content (normalised ProseMirror JSON; null: never edited). */
export async function fetchPage(id: string, signal?: AbortSignal): Promise<{ page: PageMeta; content: Json | null; mode: "write" | "read" }> {
  return apiFetch(pagePath(id), { signal });
}

export const pageTrashKey = (projectId: string) => ["page-trash", projectId] as const;

/** Newest first, at most 30 days old. */
export async function fetchTrash(projectId: string): Promise<TrashedPage[]> {
  return (await apiFetch<{ pages: TrashedPage[] }>(`${projectPages(projectId)}/trash`)).pages;
}

export interface PageRevision {
  id: string;
  created_at: string;
  editors: { id: string; name: string }[];
}

export async function fetchRevisions(pageId: string): Promise<PageRevision[]> {
  return (await apiFetch<{ revisions: PageRevision[] }>(`${pagePath(pageId)}/revisions`)).revisions;
}

export async function fetchRevision(id: string): Promise<{ revision: { id: string; page_id: string; created_at: string }; content: Json | null }> {
  return apiFetch(`/api/page-revisions/${encodeURIComponent(id)}`);
}

/** collab itself gives up on a socket without a token after 5 s. */
const TOKEN_TIMEOUT_MS = 10_000;

/** A one-minute token for the collab server; never stored or logged. */
export async function fetchCollabToken(pageId: string, signal?: AbortSignal): Promise<{ token: string; expires_at: string; url: string; document: string; mode: "write" | "read" }> {
  return apiFetch(`${pagePath(pageId)}/collab-token`, { method: "POST", mutationId: newMutationId(), signal, timeoutMs: TOKEN_TIMEOUT_MS });
}

// --- the list

export function pageTitle(p: { title: string }): string {
  return p.title.trim() || "Tanpa judul";
}

/** A top-level page with its sub-pages (one level, G16). */
export interface PageNode {
  page: PageMeta;
  children: PageMeta[];
}

/** List order: sort_key by code units (the column is COLLATE "C"), then id. */
function comparePages(a: PageMeta, b: PageMeta): number {
  if (a.sort_key !== b.sort_key) return a.sort_key < b.sort_key ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The pages under one parent (null: top level) in list order, as the api sees them. */
export function siblingsOf(pages: Iterable<PageMeta>, parentId: string | null): PageMeta[] {
  return [...pages].filter((p) => p.parent_id === parentId).sort(comparePages);
}

/** A page whose parent is not a top-level page of the list shows at the top: no page is ever invisible. */
export function buildPageTree(pages: Iterable<PageMeta>): PageNode[] {
  const all = [...pages].sort(comparePages);
  const nodes = new Map<string, PageNode>();
  for (const p of all) if (p.parent_id === null) nodes.set(p.id, { page: p, children: [] });
  const top: PageNode[] = [];
  for (const p of all) {
    const parent = p.parent_id === null ? undefined : nodes.get(p.parent_id);
    if (parent) parent.children.push(p);
    else top.push(nodes.get(p.id) ?? { page: p, children: [] });
  }
  return top;
}

/** "Cari halaman": pages whose title contains `q`; a page that only has a matching sub-page stays as its place. */
export function filterPageTree(tree: PageNode[], q: string): PageNode[] {
  const needle = q.trim().toLocaleLowerCase("id");
  if (!needle) return tree;
  const hit = (p: PageMeta) => pageTitle(p).toLocaleLowerCase("id").includes(needle);
  return tree.map((n) => ({ page: n.page, children: n.children.filter(hit) })).filter((n) => n.children.length > 0 || hit(n.page));
}

/** Who is looking, for what they may do with a page. */
export interface Viewer {
  id: string;
  admin: boolean;
}

/**
 * May they put a page under `parent`? A public page takes its sub-pages with it, so only its creator or an admin
 * may (the api's rule, pages.mayPlaceUnder).
 */
export function mayPlaceUnder(parent: PageMeta, me: Viewer): boolean {
  return !parent.is_public || me.admin || parent.created_by === me.id;
}

export interface MoveTarget {
  id: string | null;
  label: string;
  /** Under it the page becomes public. */
  public?: boolean;
  /** Public, and not theirs to move this page under. */
  blocked?: boolean;
}

/**
 * Moving a page under a public page publishes what is written there: besides mayPlaceUnder, a member must have
 * created the page that moves (the api's pages.mayMoveUnder). A new sub-page needs mayPlaceUnder only.
 */
export function mayMoveUnder(page: PageMeta, parent: PageMeta, me: Viewer): boolean {
  return mayPlaceUnder(parent, me) && (!parent.is_public || me.admin || page.created_by === me.id);
}

/** "Pindahkan ke…": the top level, and the pages it can go under (none for a page with sub-pages). */
export function moveTargets(page: PageMeta, tree: PageNode[], me: Viewer): MoveTarget[] {
  const out: MoveTarget[] = [{ id: null, label: "Tingkat atas" }];
  if (tree.some((n) => n.page.id === page.id && n.children.length > 0)) return out;
  for (const n of tree) {
    if (n.page.parent_id !== null || n.page.id === page.id) continue;
    out.push({
      id: n.page.id,
      label: pageTitle(n.page),
      ...(n.page.is_public && { public: true }),
      ...(!mayMoveUnder(page, n.page, me) && { blocked: true }),
    });
  }
  return out;
}

/** The position to send when `movedId` becomes number `toIndex` of `siblings` (list order, the page itself included). */
export function dropPosition(siblings: PageMeta[], movedId: string, toIndex: number): PagePosition {
  const others = siblings.filter((p) => p.id !== movedId);
  if (others.length === 0) return {};
  const at = Math.max(0, Math.min(toIndex, others.length));
  return at === 0 ? { before_id: others[0].id } : { after_id: others[at - 1].id };
}

/** "Diubah 2 jam lalu oleh Budi": the later of a title or place change and a content save (which can lag a minute, G69). */
export function changedText(p: PageMeta, members: ReadonlyMap<string, Member>, meId: string, now: number): string {
  const content = p.content_updated_at !== null && compareInstant(p.content_updated_at, p.updated_at) > 0;
  const at = content ? p.content_updated_at! : p.updated_at;
  const by = content ? p.content_updated_by : p.updated_by;
  return `Diubah ${relativeTime(at, now)}${byWhom(by, members, meId)}`;
}

function byWhom(id: string | null, members: ReadonlyMap<string, Member>, meId: string): string {
  return id === null ? "" : ` oleh ${id === meId ? "Anda" : (members.get(id)?.name ?? "anggota lain")}`;
}

/** "Dihapus 3 Des oleh Budi" (the day in WIB). */
export function deletedText(p: TrashedPage, members: ReadonlyMap<string, Member>, meId: string): string {
  return `Dihapus ${formatDayMonth(todayWIB(Date.parse(p.deleted_at)))}${byWhom(p.deleted_by, members, meId)}`;
}

/** Who else has each page open, from the project's presence (an api before page presence sends no page_id). */
export function pagesOpenBy(users: PresenceUser[], members: ReadonlyMap<string, Member>, meId: string): Map<string, Member[]> {
  const out = new Map<string, Member[]>();
  for (const u of users) {
    const m = u.page_id && u.user_id !== meId ? members.get(u.user_id) : undefined;
    if (!m) continue;
    const list = out.get(u.page_id!);
    if (!list) out.set(u.page_id!, [m]);
    else if (!list.includes(m)) list.push(m);
  }
  return out;
}

/** `next`, but `prev` itself when it says the same, and the same list for every page whose people did not change. */
export function keepOpenBy(prev: Map<string, Member[]>, next: Map<string, Member[]>): Map<string, Member[]> {
  let same = prev.size === next.size;
  const out = new Map<string, Member[]>();
  for (const [id, people] of next) {
    const old = prev.get(id);
    const equal = old !== undefined && old.length === people.length && old.every((m, i) => m === people[i]);
    if (!equal) same = false;
    out.set(id, equal ? old : people);
  }
  return same ? prev : out;
}

/** /p/[key]/pages/[id] or /pages/[id], an open page (not the list, not the trash). */
export function isPageEditor(pathname: string | null): boolean {
  return /^(\/p\/[^/]+)?\/pages\/(?!trash\/?$)[^/]+\/?$/.test(pathname ?? "");
}

// --- a page just made here: its screen puts the focus in the title

let newPage: string | null = null;

export function setNewPage(id: string): void {
  newPage = id;
}

/** True once for the page made last. */
export function takeNewPage(id: string | null): boolean {
  const yes = newPage !== null && newPage === id;
  if (yes || id === null) newPage = null;
  return yes;
}
