"use client";

import { useCallback, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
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
 */
export function useItemPatch(sync: ProjectSync, itemId: string) {
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});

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
      try {
        const dto = await apiFetch<Item>(`/api/items/${encodeURIComponent(itemId)}`, {
          method: "PATCH",
          mutationId: cmid,
          timeoutMs: PATCH_TIMEOUT_MS,
          json: body,
        });
        sync.confirm(cmid, { item: dto });
        return true;
      } catch (err) {
        sync.rollback(cmid);
        setError(field, err instanceof ApiError && err.code !== "timeout" ? err.message : FAILED_MESSAGE);
        return false;
      }
    },
    [itemId, setError, sync],
  );

  const clearError = useCallback((field: FieldName) => setError(field, null), [setError]);
  return { save, errors, setError, clearError };
}
