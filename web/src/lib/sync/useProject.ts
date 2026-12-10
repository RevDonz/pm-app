"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useUser } from "@/lib/user-context";
import { openProject, releaseProject, retainProject, setPresence, usePresence } from "./socket";

/**
 * Live state of one project: the snapshot plus every event since, with
 * optimistic patches on top. `status` is "loading" until the first snapshot,
 * "forbidden" once access is gone ("Anda tidak lagi punya akses ke proyek ini").
 * Mutations go through `sync` (applyOptimistic / confirm / rollback, keyed by
 * the X-Client-Mutation-Id). `setOpenItem` reports the open detail panel as
 * presence.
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
