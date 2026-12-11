"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, apiFetch } from "@/lib/api";
import { getCachedDescription, setCachedDescription } from "@/lib/descriptionCache";
import type { Activity, Comment, Item, ItemFull, Json } from "@/lib/types";

/** GET /api/items/{id} */
export interface ItemDetail {
  item: ItemFull;
  comments: Comment[];
  activity: Activity[];
}

/** The skeleton waits this long, so a fast load never flashes it. */
export const SKELETON_DELAY_MS = 150;

const inflight = new Map<string, Promise<ItemDetail>>();

/**
 * GET /api/items/{id}, shared: a caller joins the request already in flight
 * for the item (the panel's comments/activity seed and its description need the
 * same response, so opening the panel costs one request). `fresh` always starts
 * a new one (after a resync, an older response may predate the new snapshot).
 * Every response seeds the description cache.
 */
export function loadItemDetail(itemId: string, fresh = false): Promise<ItemDetail> {
  const cur = inflight.get(itemId);
  if (cur && !fresh) return cur;
  const p: Promise<ItemDetail> = apiFetch<ItemDetail>(`/api/items/${encodeURIComponent(itemId)}`, { timeoutMs: 15_000 })
    .then((d) => {
      const it = d.item;
      if (typeof it?.description_rev === "number") setCachedDescription(itemId, it.description_rev, it.description ?? null);
      return d;
    })
    .finally(() => {
      if (inflight.get(itemId) === p) inflight.delete(itemId);
    });
  inflight.set(itemId, p);
  return p;
}

export interface ItemDescription {
  state: "loading" | "ready" | "error";
  /** The server's description at `rev`; null when empty (or not loaded yet). */
  doc: Json | null;
  rev: number;
  /** Loading for longer than SKELETON_DELAY_MS. */
  showSkeleton: boolean;
  /** Why the (re)load failed; also set while "ready" when a refetch failed. */
  error: string | null;
  /** After an error: load again. */
  retry(): void;
  /** A newer rev exists: fetch it while the current doc stays shown. */
  refetch(): void;
}

interface Loaded {
  state: ItemDescription["state"];
  doc: Json | null;
  rev: number;
  error: string | null;
}

/** What is known without a request: an empty description, or a cached (id, rev). */
function known(item: Item): Loaded | null {
  const rev = item.description_rev;
  if (item.has_description === false) return { state: "ready", doc: null, rev: rev ?? 0, error: null };
  if (rev === undefined) return null;
  const hit = getCachedDescription(item.id, rev);
  return hit === undefined ? null : { state: "ready", doc: hit, rev, error: null };
}

const LOAD_FAILED = "Gagal memuat deskripsi.";

/**
 * The description doc of the open item (spec §5.2). The store holds lean
 * items: `has_description === false` is ready at once, a cached (id, rev) too;
 * otherwise GET /api/items/{id}. An unknown rev (an event from before the lean
 * DTO) always fetches.
 */
export function useItemDescription(item: Item): ItemDescription {
  const [s, setS] = useState<Loaded>(() => known(item) ?? { state: "loading", doc: null, rev: item.description_rev ?? 0, error: null });
  const [skeletonDue, setSkeletonDue] = useState(false);

  // Layout effect: current before any passive effect, so the editor's reconcile (a child) refetches the item it saw.
  const itemRef = useRef(item);
  useLayoutEffect(() => {
    itemRef.current = item;
  }, [item]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const token = useRef(0);

  const run = useCallback((mode: "load" | "refetch") => {
    const latest = itemRef.current;
    const shortcut = mode === "refetch" && latest.description_rev !== undefined ? known(latest) : null;
    if (shortcut) {
      token.current++; // an older request still in flight must not win
      setS(shortcut);
      return;
    }
    const mine = ++token.current;
    if (mode === "load") setS((cur) => ({ ...cur, state: "loading", error: null }));
    const go = (again: boolean) =>
      loadItemDetail(latest.id).then(
        (d) => {
          if (!alive.current || mine !== token.current) return;
          const rev = d.item.description_rev ?? 0;
          // A request that was already in flight may predate the rev we were told about: once more.
          const want = itemRef.current.description_rev;
          if (!again && want !== undefined && rev < want) return void go(true);
          setS({ state: "ready", doc: d.item.description ?? null, rev, error: null });
        },
        (err) => {
          if (!alive.current || mine !== token.current) return;
          const message = err instanceof ApiError && err.status !== 0 ? `${LOAD_FAILED} ${err.message}` : LOAD_FAILED;
          setS((cur) => (cur.state === "ready" ? { ...cur, error: message } : { ...cur, state: "error", error: message }));
        },
      );
    void go(false);
  }, []);

  // First load, when nothing was known without a request.
  const initial = useRef(s.state);
  useEffect(() => {
    if (initial.current === "loading") run("load");
  }, [run]);

  useEffect(() => {
    if (s.state !== "loading") return;
    const t = setTimeout(() => setSkeletonDue(true), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(t);
      setSkeletonDue(false);
    };
  }, [s.state]);

  const retry = useCallback(() => run("load"), [run]);
  const refetch = useCallback(() => run("refetch"), [run]);
  return { ...s, showSkeleton: s.state === "loading" && skeletonDue, retry, refetch };
}
