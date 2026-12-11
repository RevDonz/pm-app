"use client";

import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { lookupItem, patchLookups } from "@/lib/lookup";
import { patchItem, type ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";

/** A save that gets no answer for this long is rolled back (the server may still apply it; the echo corrects the panel). */
export const PATCH_TIMEOUT_MS = 15_000;
export const RESYNC_MESSAGE = "Papan sedang disinkronkan, coba lagi";
export const FAILED_MESSAGE = "Gagal menyimpan perubahan";

export type FieldName =
  | "title"
  | "type"
  | "priority"
  | "due_date"
  | "assignees"
  | "labels"
  | "bug"
  | "description"
  | "requester"
  // Fase 2 (spec §5.2, §5.7, §5.8)
  | "start_date"
  | "estimate_points"
  | "parent"
  | "cycle"
  | "modules";

/**
 * Optimistic last-write-wins PATCH of item fields: applyOptimistic(cmid) → PATCH
 * with the same mutation id → confirm(cmid, {item}), or rollback and an inline
 * error for that field. Resolves true when the server accepted the change.
 * A task the store does not hold (a declined request, read through the lookup
 * cache) gets the same treatment on its lookup copy.
 */
export function useItemPatch(sync: ProjectSync, itemId: string) {
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  // Optional: a few tests render fields without a QueryClientProvider.
  const qc = useContext(QueryClientContext);

  const setError = useCallback((field: FieldName, message: string | null) => {
    setErrors((cur) => {
      if ((cur[field] ?? null) === message) return cur;
      const next = { ...cur };
      if (message === null) delete next[field];
      else next[field] = message;
      return next;
    });
  }, []);

  const save = useCallback(
    async (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>): Promise<boolean> => {
      if (sync.getState().resyncing) {
        setError(field, RESYNC_MESSAGE);
        return false;
      }
      setError(field, null);
      const cmid = newMutationId();
      sync.applyOptimistic(cmid, patchItem(itemId, optimistic));
      // Not in the store: the lookup copy is what the panel shows. Its old values of these fields, for a failure.
      const st = sync.getState();
      const offStore = qc && !st.items.has(itemId) && !st.intake.has(itemId) ? qc : null;
      const before = offStore && lookupItem(offStore, itemId);
      const undo = before ? (Object.fromEntries(Object.keys(optimistic).map((k) => [k, before[k as keyof Item]])) as Partial<Item>) : null;
      if (offStore && before) patchLookups(offStore, itemId, (it) => ({ ...it, ...optimistic }));
      try {
        const dto = await apiFetch<Item>(`/api/items/${encodeURIComponent(itemId)}`, {
          method: "PATCH",
          mutationId: cmid,
          timeoutMs: PATCH_TIMEOUT_MS,
          json: body,
        });
        sync.confirm(cmid, { item: dto });
        // Newer than the copy unless an echo already brought a later version.
        if (offStore && before) patchLookups(offStore, itemId, (it) => (it.version > dto.version ? it : { ...it, ...dto }));
        return true;
      } catch (err) {
        sync.rollback(cmid);
        if (offStore && undo) patchLookups(offStore, itemId, (it) => ({ ...it, ...undo }));
        setError(field, err instanceof ApiError && err.code !== "timeout" ? err.message : FAILED_MESSAGE);
        return false;
      }
    },
    [itemId, setError, sync, qc],
  );

  const clearError = useCallback((field: FieldName) => setError(field, null), [setError]);
  return { save, errors, setError, clearError };
}
