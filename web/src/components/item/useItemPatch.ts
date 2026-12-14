"use client";

import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useState } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE, WRITE_TIMEOUT_MS } from "@/lib/api";
import { cancelLookups, lookupItem, patchLookups } from "@/lib/lookup";
import { patchItem, type ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";

/** A save that gets no answer for this long is rolled back (the server may still apply it; the echo corrects the panel). */
export const PATCH_TIMEOUT_MS = WRITE_TIMEOUT_MS;
export { RESYNC_MESSAGE };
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

// Saves on a task's lookup copy (a task the store does not hold), across every hook instance (panel, palette):
// which save last wrote each field, and the optimistic values of the saves still in flight.
let saveSeq = 0;
const lastWrite = new Map<string, number>();
const inFlight = new Map<string, Map<number, Partial<Item>>>();
/** The saves of `itemId` still in flight, oldest first. */
const pendingOf = (itemId: string): [number, Partial<Item>][] => [...(inFlight.get(itemId) ?? new Map<number, Partial<Item>>()).entries()].sort((a, b) => a[0] - b[0]);
const fieldKey = (itemId: string, k: string) => `${itemId}\u0000${k}`;

/** The copy after the server's answer: replaced by it (F3: a cleared optional field is an absent key), the full item's description kept, with the saves still in flight laid over it. */
function answered(copy: Item, dto: Item, pending: Iterable<Partial<Item>>): Item {
  const next: Item = "description" in copy ? ({ ...dto, description: (copy as { description?: unknown }).description } as Item) : { ...dto };
  for (const p of pending) Object.assign(next, p);
  return next;
}

/** One field's write: the PATCH body and what the store shows until the answer. */
export interface ItemPatch {
  field: FieldName;
  body: Record<string, unknown>;
  optimistic: Partial<Item>;
}

/** The answer of a save: the server accepted it, or why not (the api's Indonesian message; `code` when known). */
export type PatchOutcome = { ok: true } | { ok: false; message: string; code?: string };

/**
 * Optimistic last-write-wins PATCH of item fields, shared by the panel (useItemPatch) and the layouts
 * (useItemPatcher): applyOptimistic(cmid) → PATCH with the same mutation id → confirm(cmid, {item}), or
 * rollback. Refused while the project resyncs, and for a task still being created (a temp id: the api does
 * not know it yet). A task the store does not hold (a declined request, read
 * through the lookup cache) gets the same treatment on its lookup copy.
 */
export async function saveItemPatch(sync: ProjectSync, qc: QueryClient | undefined, itemId: string, patch: ItemPatch): Promise<PatchOutcome> {
  const { body, optimistic } = patch;
  if (isTempItem({ id: itemId })) return { ok: false, message: FAILED_MESSAGE, code: "temp_item" };
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE, code: "resyncing" };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, patchItem(itemId, optimistic));
  // Not in the store: the lookup copy is what the panel shows. Its old values of these fields, for a failure.
  const st = sync.getState();
  const offStore = qc && !st.items.has(itemId) && !st.intake.has(itemId) ? qc : null;
  const seq = ++saveSeq;
  // The request leaves now, before any wait below: requests reach the api in the order of the saves.
  const request = apiFetch<Item>(`/api/items/${encodeURIComponent(itemId)}`, {
    method: "PATCH",
    mutationId: cmid,
    timeoutMs: PATCH_TIMEOUT_MS,
    json: body,
  });
  request.catch(() => {}); // awaited below; this only keeps an early failure from reading as unhandled
  let before: Item | undefined;
  if (offStore) {
    before = lookupItem(offStore, itemId);
    if (before) {
      for (const k of Object.keys(optimistic)) lastWrite.set(fieldKey(itemId, k), seq);
      const mine = inFlight.get(itemId) ?? new Map<number, Partial<Item>>();
      mine.set(seq, optimistic);
      inFlight.set(itemId, mine);
      // A refetch in flight would land its older answer over this write (and its cancel would revert it).
      const cancelling = cancelLookups(offStore, itemId);
      if (cancelling) await cancelling;
      // Every save still in flight, oldest first: a write delayed by the cancel never puts an older value on top.
      patchLookups(offStore, itemId, (it) => Object.assign({ ...it }, ...pendingOf(itemId).map(([, p]) => p)));
    }
  }
  const later = () => pendingOf(itemId).filter(([n]) => n > seq).map(([, p]) => p);
  const done = () => {
    for (const k of Object.keys(optimistic)) if (lastWrite.get(fieldKey(itemId, k)) === seq) lastWrite.delete(fieldKey(itemId, k));
    const mine = inFlight.get(itemId);
    mine?.delete(seq);
    if (mine && mine.size === 0) inFlight.delete(itemId);
  };
  try {
    const dto = await request;
    sync.confirm(cmid, { item: dto });
    // The answer replaces the copy unless an echo already brought a later version; newer saves stay on top.
    if (offStore && before) patchLookups(offStore, itemId, (it) => (it.version > dto.version ? it : answered(it, dto, later())));
    done();
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    if (offStore && before) {
      // Only the fields no later save has written since (an older failure never undoes a newer save).
      const undo = Object.fromEntries(
        Object.keys(optimistic)
          .filter((k) => lastWrite.get(fieldKey(itemId, k)) === seq)
          .map((k) => [k, before![k as keyof Item]]),
      ) as Partial<Item>;
      if (Object.keys(undo).length > 0) patchLookups(offStore, itemId, (it) => ({ ...it, ...undo }));
    }
    done();
    if (err instanceof ApiError) return { ok: false, message: err.code === "timeout" ? FAILED_MESSAGE : err.message, code: err.code };
    return { ok: false, message: FAILED_MESSAGE };
  }
}

/**
 * The panel's field saves: saveItemPatch plus an inline error per field. Resolves true when the server
 * accepted the change.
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
      const out = await saveItemPatch(sync, qc, itemId, { field, body, optimistic });
      if (!out.ok) setError(field, out.message);
      return out.ok;
    },
    [itemId, setError, sync, qc],
  );

  const clearError = useCallback((field: FieldName) => setError(field, null), [setError]);
  return { save, errors, setError, clearError };
}

/**
 * The layouts' writes (Tabel cells, Kalender and Gantt drags; spec §5.1 "Hook tulis bersama"): any task of
 * the project, one field at a time, through the same path as the panel. Status never goes through here
 * (useMoveItem + useWorkflowDialogs).
 *
 * It does not know about read-only tasks: callers gate on itemReadOnly(item, projectArchived) (lib/readOnly)
 * and offer no edit there (the api would answer 409 item_archived / project_archived). Temp ids are refused here.
 */
export function useItemPatcher(sync: ProjectSync): (itemId: string, patch: ItemPatch) => Promise<PatchOutcome> {
  const qc = useContext(QueryClientContext);
  return useCallback((itemId: string, patch: ItemPatch) => saveItemPatch(sync, qc, itemId, patch), [sync, qc]);
}
