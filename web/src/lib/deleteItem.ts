import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE, WRITE_TIMEOUT_MS } from "@/lib/api";
import { removeItem, type ProjectSync } from "@/lib/sync/ProjectSync";

export const DELETE_TIMEOUT_MS = WRITE_TIMEOUT_MS;
export const DELETE_FAILED = "Gagal menghapus task";

/**
 * Optimistic DELETE /api/items/{id}: the card disappears at once; a failure
 * rolls it back. The 204 has no body, so the patch is held until the
 * item.deleted echo (bounded by the sync's echo grace).
 */
export async function deleteItem(sync: ProjectSync, itemId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, removeItem(itemId));
  try {
    await apiFetch<void>(`/api/items/${encodeURIComponent(itemId)}`, { method: "DELETE", mutationId: cmid, timeoutMs: DELETE_TIMEOUT_MS });
    sync.confirm(cmid);
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    return { ok: false, message: err instanceof ApiError && err.status !== 0 ? err.message : DELETE_FAILED };
  }
}
