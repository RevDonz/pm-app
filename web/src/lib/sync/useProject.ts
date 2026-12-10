"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useUser } from "@/lib/user-context";
import { openProject, releaseProject, retainProject, setPresence, usePresence } from "./socket";

/**
 * Live state of one project: the snapshot plus every event since, with
 * optimistic patches on top.
 *
 * Contract for the board and detail views:
 * - `status`: "loading" until the first snapshot; "ready"; "forbidden" once
 *   access is gone (show "Anda tidak lagi punya akses ke proyek ini");
 *   "error" when reloading the snapshot failed 3 times in a row (show
 *   "Gagal memuat ulang papan. Mencoba lagi…"; retries continue).
 * - `resyncing`: a reload is in flight. The last good board stays on screen
 *   but is not live: dim it and disable mutations until it clears.
 * - Mutations go through `sync`: applyOptimistic(cmid, patch) before the
 *   request (cmid = its X-Client-Mutation-Id), then confirm(cmid, {item}) with
 *   the response DTO on success, or rollback(cmid) on failure.
 * - `comments` / `activity` hold only what was seeded or streamed: the detail
 *   panel seeds them with sync.seedItemDetail(itemId, …) from GET
 *   /api/items/{id}, again whenever `resyncing` turns false (a reload clears them).
 * - `setOpenItem(itemId | null)` reports the open detail panel as presence.
 */
export function useProject(projectId: string) {
  const me = useUser();
  const sync = openProject(projectId, me.id);

  useEffect(() => {
    retainProject(projectId);
    return () => releaseProject(projectId);
  }, [projectId, sync]);

  const state = useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
  const presence = usePresence(projectId);
  const setOpenItem = useCallback((itemId: string | null) => setPresence(projectId, itemId), [projectId]);

  return { ...state, presence, sync, setOpenItem };
}
