// Pure logic of the Ctrl+K palette (spec §5.11): its navigation state, the
// query syntax, matching and merging task results, and the screen-reader text.
// The component (components/palette/CommandPalette.tsx) renders it.

import { ApiError } from "./api";
import { compareInstant } from "./instant";
import type { ProjectRef } from "./search";
import type { Item, SearchResult, Segment } from "./types";

/**
 * How long typing must pause before the server is asked (ruling F26: at least
 * 250 ms; the api allows 60 searches a minute per user). Local results show at once.
 */
export const SEARCH_DEBOUNCE_MS = 250;
/** "Mencari…" shows, and the live region speaks, once a state has lasted this long. */
export const LIVE_DELAY_MS = 150;

/**
 * What a keydown means to the palette: "toggle" for Ctrl+K / ⌘K, "swallow" for
 * its auto-repeat (still kept from the browser and the editor), null otherwise.
 * e.code too: on a non-Latin layout e.key is another letter.
 */
export function paletteKeyAction(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat">): "toggle" | "swallow" | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return null;
  if (e.key.toLowerCase() !== "k" && e.code !== "KeyK") return null;
  return e.repeat ? "swallow" : "toggle";
}

/** Nested lists a command can open inside the palette. */
export type LevelId = "status" | "assign" | "priority" | "labels" | "cycle" | "theme" | "archive";

/** The input's placeholder inside a level. */
export const LEVEL_PLACEHOLDER: Record<LevelId, string> = {
  status: "Cari status…",
  assign: "Cari anggota…",
  priority: "Cari prioritas…",
  labels: "Cari label…",
  cycle: "Cari siklus…",
  theme: "Cari tema…",
  archive: "Cari di arsip…",
};

export const LEVEL_TITLE: Record<LevelId, string> = {
  status: "Ubah status",
  assign: "Tugaskan ke",
  priority: "Ubah prioritas",
  labels: "Ubah label",
  cycle: "Pindah ke siklus",
  theme: "Ganti tema",
  archive: "Cari di arsip",
};

export interface Level {
  id: LevelId;
  /** The query of the level below, given back when this level is left. */
  parentQuery: string;
}

export interface PaletteState {
  open: boolean;
  query: string;
  /** Open nested levels, innermost last; empty at the top. */
  stack: Level[];
  /** Counts the openings, so a reopened palette starts afresh. */
  session: number;
}

export const INITIAL_PALETTE: PaletteState = { open: false, query: "", stack: [], session: 0 };

export type PaletteAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "query"; query: string }
  /** Enters a level. keepQuery: the new level starts with the current query ("Cari di arsip"). */
  | { type: "push"; level: LevelId; keepQuery?: boolean }
  /** Esc: up one level, or close at the top. */
  | { type: "escape" }
  /** Backspace on an empty input: up one level (nothing at the top). */
  | { type: "backspace" };

function pop(s: PaletteState): PaletteState {
  const top = s.stack[s.stack.length - 1];
  return { ...s, stack: s.stack.slice(0, -1), query: top.parentQuery };
}

export function paletteReducer(s: PaletteState, a: PaletteAction): PaletteState {
  switch (a.type) {
    case "open":
      return s.open ? s : { open: true, query: "", stack: [], session: s.session + 1 };
    case "close":
      return s.open ? { ...s, open: false, query: "", stack: [] } : s;
    case "query":
      return a.query === s.query ? s : { ...s, query: a.query };
    case "push":
      return { ...s, stack: [...s.stack, { id: a.level, parentQuery: s.query }], query: a.keepQuery ? s.query : "" };
    case "escape":
      if (s.stack.length > 0) return pop(s);
      return { ...s, open: false, query: "", stack: [] };
    case "backspace":
      if (s.query !== "" || s.stack.length === 0) return s;
      return pop(s);
  }
}

/** "Ubah status ›" for the open levels, "" at the top. */
export function breadcrumb(s: Pick<PaletteState, "stack">): string {
  return s.stack.map((l) => `${LEVEL_TITLE[l.id]} ›`).join(" ");
}

/** A leading ">" asks for commands only. */
export function parseQuery(input: string): { commandsOnly: boolean; text: string } {
  const t = input.trimStart();
  if (t.startsWith(">")) return { commandsOnly: true, text: t.slice(1).trim() };
  return { commandsOnly: false, text: input.trim() };
}

function words(q: string): string[] {
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
}

/** Every word of q is in `text` (case-insensitive). An empty q matches. */
export function textMatches(text: string, q: string): boolean {
  const hay = text.toLowerCase();
  return words(q).every((w) => hay.includes(w));
}

/**
 * Tasks of the open project's store whose key or title contains q (the
 * board's search box rule, F19), best first: the exact key, a key containing q,
 * a title starting with q, then the rest; newer first within each.
 */
export function localTaskMatches(items: Iterable<Item>, q: string, max = 20): Item[] {
  const needle = q.trim().toLowerCase();
  if (needle === "") return [];
  const scored: { it: Item; rank: number }[] = [];
  for (const it of items) {
    const key = it.key.toLowerCase();
    const title = it.title.toLowerCase();
    let rank: number;
    if (key === needle) rank = 0;
    else if (key.includes(needle)) rank = 1;
    else if (title.startsWith(needle)) rank = 2;
    else if (title.includes(needle)) rank = 3;
    else continue;
    scored.push({ it, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || compareInstant(b.it.updated_at, a.it.updated_at) || a.it.number - b.it.number);
  return scored.slice(0, max).map((s) => s.it);
}

/** One task row of the palette. project null: a local item, of the project on screen. */
export interface TaskRow {
  item: Item;
  project: ProjectRef | null;
  match: SearchResult["match"] | null;
  snippet: Segment[] | null;
}

/**
 * Local rows first, in their order, with the store's (fresher) copy of the
 * item but the server's match and snippet when it has them; then the server's
 * other rows in its ranking. Local rows never move when the server answers,
 * so the highlighted row stays put. At most `max`.
 */
export function mergeTaskResults(local: Item[], server: SearchResult[], max = 20): TaskRow[] {
  const byId = new Map(server.map((r) => [r.item.id, r]));
  const rows: TaskRow[] = [];
  const seen = new Set<string>();
  for (const it of local) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const r = byId.get(it.id);
    rows.push({ item: it, project: r?.project ?? null, match: r?.match ?? null, snippet: r?.snippet ?? null });
  }
  for (const r of server) {
    if (seen.has(r.item.id)) continue;
    seen.add(r.item.id);
    rows.push({ item: r.item, project: r.project, match: r.match, snippet: r.snippet });
  }
  return rows.slice(0, max);
}

/**
 * Splits `text` into plain and hit segments: every case-insensitive
 * occurrence of every word of q is a hit (overlaps merged). The caller renders
 * the segments as text, hits in <mark>.
 */
export function highlight(text: string, q: string): Segment[] {
  const lower = text.toLowerCase();
  const hit = new Array<boolean>(text.length).fill(false);
  for (const w of words(q)) {
    // Lower-casing can change the length of some characters (İ); then the positions would not line up.
    if (lower.length !== text.length) break;
    for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + 1)) hit.fill(true, at, at + w.length);
  }
  const out: Segment[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = out[out.length - 1];
    if (last && last.hit === hit[i]) last.text += text[i];
    else out.push({ text: text[i], hit: hit[i] });
  }
  return out.length ? out : [{ text, hit: false }];
}

export const SEARCH_FAILED = "Pencarian gagal. Coba lagi.";

/** What to show for a failed search: the api's own words for a timeout or the rate limit. */
export function searchErrorText(err: unknown): string {
  if (err instanceof ApiError && (err.code === "search_timeout" || err.status === 429)) return err.message;
  return SEARCH_FAILED;
}

export const noMatchText = (q: string) => `Tidak ada yang cocok dengan "${q}".`;

/** The one live region: "Mencari…", then "{n} hasil" (or no match, or the error). Empty without a query. */
export function liveText(s: { q: string; pending: boolean; error: string | null; count: number }): string {
  if (s.q === "") return "";
  if (s.pending) return "Mencari…";
  if (s.error) return s.error;
  return s.count === 0 ? noMatchText(s.q) : `${s.count} hasil`;
}

/**
 * Polls (every 50 ms) until `find` answers, then calls `then`; gives up after
 * `ms`. Returns a cancel function: the caller stops it when it unmounts or the
 * user goes elsewhere meanwhile.
 */
export function whenFound<T>(find: () => T | null | undefined, then: (v: T) => void, ms = 5_000): () => void {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let live = true;
  const tick = () => {
    timer = null;
    if (!live) return;
    const v = find();
    if (v) {
      live = false;
      return then(v);
    }
    if (Date.now() - start < ms) timer = setTimeout(tick, 50);
  };
  tick();
  return () => {
    live = false;
    if (timer !== null) clearTimeout(timer);
  };
}
