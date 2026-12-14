import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE, WRITE_TIMEOUT_MS } from "@/lib/api";
import { compareInstant } from "@/lib/instant";
import { addComment, removeComment, type ProjectSync } from "@/lib/sync/ProjectSync";
import type { Comment, Json } from "@/lib/types";

/** A comment request that gets no answer for this long is rolled back (the echo corrects it if the server did apply it). */
export const COMMENT_TIMEOUT_MS = WRITE_TIMEOUT_MS;
export { RESYNC_MESSAGE };
export const SEND_FAILED = "Gagal mengirim komentar";
export const SEND_UNSURE = "Belum pasti terkirim. Periksa daftar komentar sebelum mengirim ulang.";
const TEMP_PREFIX = "temp-comment-";

export type Outcome = { ok: true } | { ok: false; message: string };

/** One item's comments, oldest first (ties by id, which is time-ordered). */
export function commentsOf(all: ReadonlyMap<string, Comment>, itemId: string): Comment[] {
  const out: Comment[] = [];
  for (const c of all.values()) if (c.item_id === itemId) out.push(c);
  return out.sort((a, b) => compareInstant(a.created_at, b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const isTempComment = (c: Pick<Comment, "id">) => c.id.startsWith(TEMP_PREFIX);

/** Plain text of a TipTap document (mentions as @label), blocks separated by newlines. */
export function docText(doc: Json): string {
  type Node = { type?: string; text?: string; attrs?: { id?: string; label?: string }; content?: Node[] };
  const walk = (n: Node): string => {
    if (n.type === "text") return n.text ?? "";
    if (n.type === "mention") return `@${n.attrs?.label ?? n.attrs?.id ?? ""}`;
    if (n.type === "hardBreak") return "\n";
    const inner = (n.content ?? []).map(walk).join("");
    return n.type === "doc" ? inner : `${inner}\n`;
  };
  return doc && typeof doc === "object" ? walk(doc as Node) : "";
}

const messageOf = (err: unknown, fallback: string) => (err instanceof ApiError && err.code !== "timeout" && err.code !== "network" ? err.message : fallback);

/**
 * Optimistic send: a temp comment appears at once, POST carries the same
 * mutation id, and the response (or the echo) swaps in the real one. On an
 * error the temp comment is rolled back and the server's message returned.
 */
export async function sendComment(
  sync: ProjectSync,
  args: { itemId: string; userId: string; body: Json; toRequester: boolean },
): Promise<Outcome> {
  const text = docText(args.body).trim();
  if (text === "") return { ok: false, message: "Komentar tidak boleh kosong" };
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  const temp: Comment = {
    id: `${TEMP_PREFIX}${cmid}`,
    item_id: args.itemId,
    kind: "member",
    author_user_id: args.userId,
    requester_name: null,
    body: args.body,
    body_text: text,
    to_requester: args.toRequester,
    version: 0,
    created_at: new Date().toISOString(),
    edited_at: null,
  };
  sync.applyOptimistic(cmid, addComment(temp));
  try {
    const dto = await apiFetch<Comment>(`/api/items/${encodeURIComponent(args.itemId)}/comments`, {
      method: "POST",
      mutationId: cmid,
      timeoutMs: COMMENT_TIMEOUT_MS,
      json: { body: args.body, to_requester: args.toRequester },
    });
    sync.confirm(cmid, { comment: dto });
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    // A timeout may still have been applied: say so instead of inviting an immediate duplicate.
    if (err instanceof ApiError && err.code === "timeout") return { ok: false, message: SEND_UNSURE };
    return { ok: false, message: messageOf(err, SEND_FAILED) };
  }
}

/** PATCH /api/comments/{id}: the response becomes the comment (version-guarded). */
export async function editComment(sync: ProjectSync, id: string, body: Json): Promise<Outcome> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  try {
    const dto = await apiFetch<Comment>(`/api/comments/${encodeURIComponent(id)}`, { method: "PATCH", mutationId: cmid, timeoutMs: COMMENT_TIMEOUT_MS, json: { body } });
    sync.confirm(cmid, { comment: dto });
    return { ok: true };
  } catch (err) {
    return { ok: false, message: messageOf(err, "Gagal menyimpan komentar") };
  }
}

/** DELETE /api/comments/{id}: hidden at once, back on a failure; the echo makes it final. */
export async function deleteComment(sync: ProjectSync, id: string): Promise<Outcome> {
  if (sync.getState().resyncing) return { ok: false, message: RESYNC_MESSAGE };
  const cmid = newMutationId();
  sync.applyOptimistic(cmid, removeComment(id));
  try {
    await apiFetch<void>(`/api/comments/${encodeURIComponent(id)}`, { method: "DELETE", mutationId: cmid, timeoutMs: COMMENT_TIMEOUT_MS });
    sync.confirm(cmid); // the comment.deleted echo ends the patch; bounded by the echo grace otherwise
    return { ok: true };
  } catch (err) {
    sync.rollback(cmid);
    return { ok: false, message: messageOf(err, "Gagal menghapus komentar") };
  }
}
