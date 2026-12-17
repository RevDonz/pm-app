"use client";

import type { Editor as TipTapEditor } from "@tiptap/react";
import { Mail } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { formatJakarta, relativeTime } from "@/lib/activity";
import { deleteComment, docText, editComment, isTempComment, sendComment } from "@/lib/comments";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Comment, Item, Json, Member } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Chip } from "@/components/ui/Chip";
import { requestersOf } from "@/lib/requesters";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { Tooltip } from "@/components/ui/Tooltip";
import { CommentEditor } from "./CommentEditor";
import { RichText } from "./RichText";

export interface CommentsProps {
  item: Item;
  members: Member[];
  sync: ProjectSync;
  /** This item's comments, oldest first (temp comments of an unconfirmed send included). */
  comments: Comment[];
  loading: boolean;
  /** Why the comments cannot load right now (offline, a failed load); shown instead of "Memuat komentar…". */
  unavailable?: string | null;
  disabled: boolean;
  /** Inside a PanelSection: no own heading (the section's header names it). */
  bare?: boolean;
  /** Whether there is an unsent draft or an edit in progress (the panel guards closing on it). */
  onDirtyChange: (dirty: boolean) => void;
  /** A read-only task: the comments only (no composer, no Sunting/Hapus; the api answers 409 item_archived). */
  readOnly?: boolean;
}

/** A comment draft (or an edit) open when the task became read-only. */
export const COMMENT_DRAFT_DROPPED = "Draf komentar dibuang karena task ini sekarang hanya bisa dibaca.";

function authorOf(c: Comment, members: Member[]): { name: string; member: Member | null } {
  if (c.kind === "requester") return { name: c.requester_name?.trim() || "Pemohon", member: null };
  const m = c.author_user_id ? (members.find((x) => x.id === c.author_user_id) ?? null) : null;
  if (m) return { name: m.name, member: m };
  return { name: c.author_label?.trim() || (c.kind === "system" ? "Sistem" : "Anggota"), member: null };
}

/** Comments of an item with the composer: oldest first, a "Kirim ke pemohon" reply option, live through comment.* events. */
export function Comments({ item, members, sync, comments, loading, unavailable = null, disabled, bare = false, onDirtyChange, readOnly = false }: CommentsProps) {
  const me = useUser();
  const id = useId();
  const now = useNow(30_000);
  const hasRequester = !!item.requester?.email;
  const toAll = requestersOf(item).length > 1;
  // Inside a PanelSection the section (and its header) is outside: no second region.
  const Wrap = bare ? "div" : "section";

  const editorRef = useRef<TipTapEditor | null>(null);
  const setEditor = useCallback((ed: TipTapEditor | null) => {
    editorRef.current = ed;
  }, []);
  const [hasText, setHasText] = useState(false);
  const [toRequester, setToRequester] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set());
  const [deleting, setDeleting] = useState<Comment | null>(null);
  // The task became read-only under an open draft (archived by someone else): the composer and the edits are gone,
  // so is their text; say so once instead of guarding a draft that can no longer be sent.
  const [dropped, setDropped] = useState(false);
  if (readOnly && (hasText || editing.size > 0)) {
    setHasText(false);
    setEditing(new Set());
    setDropped(true);
  }

  useEffect(() => {
    onDirtyChange(!readOnly && (hasText || editing.size > 0));
  }, [readOnly, hasText, editing, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const send = async () => {
    const ed = editorRef.current;
    if (!ed || disabled) return;
    const body = ed.getJSON() as Json;
    if (docText(body).trim() === "") return;
    const to = toRequester && hasRequester;
    setError(null);
    // Optimistic: the box clears now; a failure puts the text back so nothing typed is lost.
    ed.commands.clearContent(true);
    setToRequester(false);
    const res = await sendComment(sync, { itemId: item.id, userId: me.id, body, toRequester: to });
    if (res.ok) return;
    setError(res.message);
    const cur = editorRef.current;
    if (cur && docText(cur.getJSON()).trim() === "") {
      cur.commands.setContent(body as object, { emitUpdate: true });
      setToRequester(to);
    }
  };

  const setEditingId = useCallback((cid: string, on: boolean) => {
    setEditing((cur) => {
      if (cur.has(cid) === on) return cur;
      const next = new Set(cur);
      if (on) next.add(cid);
      else next.delete(cid);
      return next;
    });
  }, []);

  const confirmDelete = async () => {
    const c = deleting;
    setDeleting(null);
    if (!c) return;
    setError(null);
    const res = await deleteComment(sync, c.id);
    if (!res.ok) setError(res.message);
  };

  return (
    <Wrap aria-labelledby={bare ? undefined : `${id}-title`} className="flex flex-col gap-3">
      {!bare && (
        <h3 id={`${id}-title`} className="text-sm font-semibold text-text">
          Komentar
        </h3>
      )}

      {comments.length === 0 ? (
        <p className="text-sm text-muted">{loading ? (unavailable ?? "Memuat komentar…") : "Belum ada komentar."}</p>
      ) : (
        <ol aria-label="Daftar komentar" className="flex flex-col gap-2">
          {comments.map((c) => (
            <CommentRow
              key={c.id}
              comment={c}
              members={members}
              now={now}
              mine={!readOnly && c.kind === "member" && c.author_user_id === me.id && !isTempComment(c)}
              onEditing={setEditingId}
              onEdit={(body) => editComment(sync, c.id, body)}
              onDelete={() => setDeleting(c)}
              disabled={disabled}
            />
          ))}
        </ol>
      )}

      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
      {readOnly && dropped && (
        <p role="status" data-draft-dropped className="text-xs font-semibold text-muted">
          {COMMENT_DRAFT_DROPPED}
        </p>
      )}

      {!readOnly && (
        <div className="flex flex-col gap-2">
          <CommentEditor members={members} label="Komentar baru" disabled={disabled} onSubmit={() => void send()} onContent={setHasText} onEditor={setEditor} />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Button onClick={() => void send()} disabled={!hasText || disabled}>
              Kirim komentar
            </Button>
            {hasRequester && (
              <div className="flex min-h-11 items-center gap-2 md:min-h-9">
                <input
                  id={`${id}-to-requester`}
                  type="checkbox"
                  checked={toRequester}
                  onChange={(e) => setToRequester(e.target.checked)}
                  className="size-5 accent-[var(--accent)] md:size-4"
                />
                <label htmlFor={`${id}-to-requester`} className="text-sm text-text">
                  {toAll ? "Kirim ke semua pemohon" : "Kirim ke pemohon"}
                </label>
              </div>
            )}
            <span className="text-xs text-muted">Ketik @ untuk menyebut anggota · Ctrl+Enter</span>
          </div>
        </div>
      )}

      <Dialog open={!!deleting} onOpenChange={(open) => !open && setDeleting(null)} title="Hapus komentar?" description="Komentar yang dihapus tidak bisa dikembalikan.">
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleting(null)}>
            Batal
          </Button>
          <Button variant="danger" onClick={() => void confirmDelete()}>
            Hapus
          </Button>
        </div>
      </Dialog>
    </Wrap>
  );
}

interface RowProps {
  comment: Comment;
  members: Member[];
  now: number;
  mine: boolean;
  disabled: boolean;
  onEditing: (id: string, on: boolean) => void;
  onEdit: (body: Json) => Promise<{ ok: true } | { ok: false; message: string }>;
  onDelete: () => void;
}

function CommentRow({ comment: c, members, now, mine, disabled, onEditing, onEdit, onDelete }: RowProps) {
  const { name, member } = authorOf(c, members);
  const pending = isTempComment(c);
  const [editing, setEditingState] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editorRef = useRef<TipTapEditor | null>(null);
  const setEditor = useCallback((ed: TipTapEditor | null) => {
    editorRef.current = ed;
  }, []);

  // Only an edit box whose content differs from the stored comment counts as unsaved.
  const [changed, setChanged] = useState(false);
  const setEditing = (on: boolean) => {
    setEditingState(on);
    setChanged(false);
    setError(null);
  };
  // No longer editable (the task became read-only under the edit): the edit box closes, its text is dropped.
  if (editing && !mine) {
    setEditingState(false);
    setChanged(false);
  }
  useEffect(() => {
    onEditing(c.id, editing && changed);
  }, [c.id, editing, changed, onEditing]);
  useEffect(() => () => onEditing(c.id, false), [c.id, onEditing]);

  const save = async () => {
    const ed = editorRef.current;
    if (!ed || saving) return;
    const body = ed.getJSON() as Json;
    if (docText(body).trim() === "") return setError("Komentar tidak boleh kosong");
    setSaving(true);
    const res = await onEdit(body);
    setSaving(false);
    if (res.ok) setEditing(false);
    else setError(res.message);
  };

  const requester = c.kind === "requester";
  return (
    <li
      data-comment-id={c.id}
      data-kind={c.kind}
      className={cn("flex flex-col gap-1 rounded-control border border-border px-3 py-2", requester ? "bg-chip-high-bg" : "bg-surface", pending && "opacity-70")}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        {member && <Avatar name={member.name} color={member.avatar_color} size="sm" />}
        <span className="text-sm font-semibold text-text">{name}</span>
        {requester && <Chip tone="high">Pemohon</Chip>}
        {c.to_requester && (
          <span className="inline-flex items-center gap-1 text-muted">
            <Mail aria-hidden className="size-3.5" />
            {/* The api skips a requester email past its daily limit (the reply itself is saved). */}
            {c.requester_email_status === "skipped" ? "email tidak dikirim (batas harian)" : "dikirim ke pemohon"}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2 text-muted">
          {c.edited_at && <span>(diedit)</span>}
          {pending ? (
            <span role="status">Mengirim…</span>
          ) : (
            <Tooltip content={formatJakarta(c.created_at)}>
              <time dateTime={c.created_at} tabIndex={0}>
                {relativeTime(c.created_at, now)}
              </time>
            </Tooltip>
          )}
        </span>
      </div>

      {editing ? (
        <div className="flex flex-col gap-2">
          <CommentEditor members={members} label="Sunting komentar" initialDoc={c.body} autoFocus disabled={saving} onSubmit={() => void save()} onChanged={setChanged} onEditor={setEditor} />
          {error && (
            <p role="alert" className="text-xs font-semibold text-danger">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button onClick={() => void save()} loading={saving}>
              Simpan
            </Button>
            <Button variant="secondary" onClick={() => setEditing(false)} disabled={saving}>
              Batal
            </Button>
          </div>
        </div>
      ) : (
        <>
          <RichText doc={c.body} />
          {mine && (
            <div className="flex gap-1 text-xs">
              <button
                type="button"
                onClick={() => setEditing(true)}
                disabled={disabled}
                aria-label="Sunting komentar"
                className="inline-flex min-h-11 items-center rounded-control px-2 font-semibold text-muted hover:bg-bg hover:text-text disabled:opacity-50 md:min-h-8"
              >
                Sunting
              </button>
              <button
                type="button"
                onClick={onDelete}
                disabled={disabled}
                aria-label="Hapus komentar"
                className="inline-flex min-h-11 items-center rounded-control px-2 font-semibold text-muted hover:bg-bg hover:text-danger disabled:opacity-50 md:min-h-8"
              >
                Hapus
              </button>
            </div>
          )}
        </>
      )}
    </li>
  );
}
