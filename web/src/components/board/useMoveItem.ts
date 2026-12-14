"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE, WRITE_TIMEOUT_MS } from "@/lib/api";
import { compareItems } from "@/lib/board";
import { celebrateIfAllowed } from "@/lib/confetti";
import { between } from "@/lib/rank";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Status } from "@/lib/types";
import { isTempItem } from "./useCreateItem";

/** Extra fields of POST /api/items/{id}/move that a dialog can collect (Task 19b). */
export interface MoveExtras {
  completion_note?: string;
  close_without_confirmation_reason?: string;
  notify_requester?: boolean;
}

/** Runs before a move is sent. `null` cancels it. */
export interface DropInterceptor {
  (item: Item, toStatus: Status): Promise<MoveExtras | null>;
  /**
   * Called by useMoveItem once the move request settled (after the interceptor answered with extras):
   * `error` is null on success; `retry` sends the same move again, re-entering the interceptor.
   */
  settled?: (itemId: string, outcome: { error: string | null; retry: () => void }) => void;
}

/** A move that gets no answer for this long is rolled back: the card must not stay locked forever. */
export const MOVE_TIMEOUT_MS = WRITE_TIMEOUT_MS;
export { RESYNC_MESSAGE };
const FAILED_MESSAGE = "Gagal memindahkan task";

export const defaultInterceptor: DropInterceptor = async () => ({});

export interface MoveItem {
  /**
   * Moves a card to `toStatusId`. `index` is its place in the target column
   * without the card itself (null = the end). With `among` (the visible card ids
   * of the target column without the dragged card, while a filter hides some),
   * `index` counts in that list and the sort key falls between those visible
   * neighbours, wherever the hidden cards are.
   */
  move(itemId: string, toStatusId: string, index: number | null, among?: string[]): Promise<void>;
  /** Cards with a move in flight (or waiting on the interceptor). */
  pending: ReadonlySet<string>;
  /** Message of the last failed move, for an inline alert. */
  error: string | null;
  clearError(): void;
}

/** A key at `index` of the whole column (without the moved card). */
function keyAt(col: Item[], index: number | null): string {
  const at = index === null ? col.length : Math.max(0, Math.min(index, col.length));
  return between(col[at - 1]?.sort_key, col[at]?.sort_key);
}

/**
 * A key between the visible neighbours `among[index - 1]` and `among[index]`
 * (spec §5.7: a drop while filtered is placed relative to the cards the user
 * sees). The midpoint can equal a hidden card's key (a0 … a2 gives a1); then the
 * key goes right after the previous visible card (before the next card of the
 * whole column), which is still between the visible neighbours.
 */
function keyAmong(col: Item[], among: string[], index: number | null): string {
  const byId = new Map(col.map((i) => [i.id, i]));
  // In the column's current order: a remote reorder while a dialog was open must not give an inverted pair.
  const visible = among
    .map((id) => byId.get(id))
    .filter((i): i is Item => i !== undefined)
    .sort(compareItems);
  const at = index === null ? visible.length : Math.max(0, Math.min(index, visible.length));
  const prev = visible[at - 1];
  const next = visible[at];
  const key = between(prev?.sort_key, next?.sort_key);
  if (!col.some((i) => i.sort_key === key)) return key;
  const after = prev ? col[col.indexOf(prev) + 1] : col[0];
  return between(prev?.sort_key, after?.sort_key);
}

/**
 * Optimistic move, modelled on useCreateItem: applyOptimistic(cmid) → POST with
 * the same mutation id → confirm(cmid, {item}) with the response DTO, or
 * rollback on error. The response is the truth: a move to Done on a card with
 * a requester comes back in "Menunggu Konfirmasi".
 */
export function useMoveItem(project: Project, sync: ProjectSync, interceptor: DropInterceptor = defaultInterceptor): MoveItem {
  void project; // the id travels in the path; kept so callers read like useCreateItem(project, sync)
  const inflight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  // The move function itself, for `retry` (a callback cannot name the const it is being assigned to).
  const moveRef = useRef<MoveItem["move"] | null>(null);

  const release = useCallback((id: string) => {
    inflight.current.delete(id);
    setPending(new Set(inflight.current));
  }, []);

  const move = useCallback(
    async (itemId: string, toStatusId: string, index: number | null, among?: string[]): Promise<void> => {
      const first = sync.getState();
      const item = first.items.get(itemId);
      const to = first.statuses.find((s) => s.id === toStatusId);
      // A retried move (the awaiting dialog is still open) must always hear back, or the dialog stays busy.
      // Every retry keeps `among`: `index` counts among the visible cards, not the whole column.
      const bail = (message: string) => interceptor.settled?.(itemId, { error: message, retry: () => void moveRef.current?.(itemId, toStatusId, index, among) });
      if (inflight.current.has(itemId)) return; // the call in flight reports for itself
      if (!item || !to || isTempItem(item)) return bail(FAILED_MESSAGE);
      if (first.resyncing) {
        setError(RESYNC_MESSAGE);
        return bail(RESYNC_MESSAGE);
      }

      inflight.current.add(itemId);
      setPending(new Set(inflight.current));
      setError(null);
      let outcome: { error: string | null } | null = null; // set once the interceptor answered with extras
      try {
        let extras: MoveExtras | null;
        try {
          extras = await interceptor(item, to);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : FAILED_MESSAGE);
          return;
        }
        if (!extras) return;
        outcome = { error: FAILED_MESSAGE };

        // Neighbours are read after the interceptor: a dialog can take a while.
        const st = sync.getState();
        const cur = st.items.get(itemId);
        if (!cur) return;
        if (st.resyncing) {
          // A reload started while the card was in the air; the board is not live, so the drop is not sent.
          setError(RESYNC_MESSAGE);
          outcome = { error: RESYNC_MESSAGE };
          return;
        }
        const col = [...st.items.values()]
          .filter((i) => i.status_id === toStatusId && i.id !== itemId && !isTempItem(i))
          .sort(compareItems);
        let sortKey: string | undefined;
        try {
          sortKey = among ? keyAmong(col, among.filter((id) => id !== itemId), index) : keyAt(col, index);
        } catch {
          sortKey = undefined; // malformed neighbour key: let the server place the card
        }

        const cmid = newMutationId();
        sync.applyOptimistic(cmid, (s) => {
          const c = s.items.get(itemId);
          if (!c) return s;
          return { ...s, items: new Map(s.items).set(itemId, { ...c, status_id: toStatusId, sort_key: sortKey ?? c.sort_key, updated_at: new Date().toISOString() }) };
        });
        try {
          const dto = await apiFetch<Item>(`/api/items/${encodeURIComponent(itemId)}/move`, {
            method: "POST",
            mutationId: cmid,
            timeoutMs: MOVE_TIMEOUT_MS,
            json: { status_id: toStatusId, sort_key: sortKey, ...extras },
          });
          sync.confirm(cmid, { item: dto });
          const landed = sync.getState().statuses.find((s) => s.id === dto.status_id);
          if (landed?.category === "done" && cur.status_id !== dto.status_id) celebrateIfAllowed();
          outcome = { error: null };
        } catch (err) {
          sync.rollback(cmid);
          // On a timeout the server may still have applied the move: the echo or a resync corrects the board.
          const message = err instanceof ApiError && err.code !== "timeout" ? err.message : FAILED_MESSAGE;
          setError(message);
          outcome = { error: message };
        }
      } finally {
        release(itemId);
        if (outcome) interceptor.settled?.(itemId, { error: outcome.error, retry: () => void moveRef.current?.(itemId, toStatusId, index, among) });
      }
    },
    [interceptor, release, sync],
  );

  useEffect(() => {
    moveRef.current = move;
  }, [move]);

  const clearError = useCallback(() => setError(null), []);
  return { move, pending, error, clearError };
}
