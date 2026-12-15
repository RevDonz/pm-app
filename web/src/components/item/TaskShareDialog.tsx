"use client";

import { Paperclip } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { PublicLink, PublicSwitch } from "@/components/share/PublicLink";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Skeleton } from "@/components/ui/Skeleton";
import { apiErrorText } from "@/lib/api";
import { formatSize, useAttachments, useUploadsDisabled } from "@/lib/attachments";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import { fetchTaskShare, setTaskShare, type TaskShare } from "@/lib/taskShare";
import type { Item } from "@/lib/types";

export interface TaskShareDialogProps {
  item: Item;
  /** The project's store: the file list follows it. */
  sync?: ProjectSync;
  /** The task's creator or an admin. */
  canManage: boolean;
  /** The project is archived (an archived task keeps its link). */
  archived: boolean;
  /** What the api said last, for the panel's "Publik" badge. */
  onChange: (isPublic: boolean) => void;
  onClose: () => void;
  returnFocus: () => void;
}

const NOTE =
  "Siapa pun yang punya tautan ini bisa membaca judul, deskripsi, lampiran, status, tenggat, dan progres subtask tanpa login. Komentar dan nama anggota tidak ikut.";

/** "Bagikan task": the switch for the public link, the link itself, and the files that go with it. */
export function TaskShareDialog({ item, sync, canManage, archived, onChange, onClose, returnFocus }: TaskShareDialogProps) {
  const [share, setShare] = useState<TaskShare | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  // Why the sharing state could not be read; `attempt` reads it again.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Only the newest answer counts: a read that started before a switch must not undo it on screen.
  const newest = useRef(0);
  const noteId = useId();
  const reasonId = useId();
  const filesId = useId();
  const files = useAttachments(item.id, sync);
  const uploadsOff = useUploadsDisabled();
  const tell = useRef(onChange);
  useEffect(() => {
    tell.current = onChange;
  });
  const show = (s: TaskShare) => {
    setShare(s);
    setLoadError(null);
    tell.current(s.is_public);
  };

  // Again whenever the task changes: someone else may have switched it.
  useEffect(() => {
    const n = ++newest.current;
    const ctl = new AbortController();
    fetchTaskShare(item.id, ctl.signal)
      .then((s) => {
        if (n === newest.current) show(s);
      })
      .catch((err) => {
        if (n !== newest.current || ctl.signal.aborted) return;
        setLoadError(apiErrorText(err, "Gagal memuat status berbagi."));
      });
    return () => ctl.abort();
  }, [item.id, item.version, attempt]);

  const flip = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(null);
    const n = ++newest.current;
    try {
      const s = await setTaskShare(item.id, on);
      if (n === newest.current) show(s);
    } catch (err) {
      setError(apiErrorText(err, on ? "Gagal membagikan task. Coba lagi." : "Gagal mematikan tautan. Coba lagi."));
      // The switch may have happened (an answer that got lost), and an archived task gets no event: read again.
      setAttempt((a) => a + 1);
    } finally {
      setBusy(false);
    }
  };

  const on = share?.is_public === true;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Bagikan task"
      description={`${item.key} ${item.title}`}
      // A long title breaks anywhere; on a short wide screen the dialog scrolls.
      className="[overflow-wrap:anywhere] md:max-h-[calc(100dvh-2rem-2*var(--sysbar-h,0px))] md:overflow-y-auto"
      // The dialog itself first: the switch is not there yet, and the file list below it must not take the focus.
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        (e.currentTarget as HTMLElement).focus();
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
    >
      <div className="mt-4 flex min-w-0 flex-col gap-3">
        {share === null ? (
          !loadError && (
            <div role="status" aria-busy="true">
              <span className="sr-only">Memuat…</span>
              <Skeleton className="h-11 rounded-control" />
            </div>
          )
        ) : (
          // Switching off stays possible in an archived project; switching on does not.
          <PublicSwitch checked={on} locked={!canManage || (archived && !on)} busy={busy} describedBy={canManage ? noteId : `${noteId} ${reasonId}`} onChange={(v) => void flip(v)} />
        )}
        <p id={noteId} className="text-sm text-muted">
          {NOTE}
        </p>
        {!canManage && <p id={reasonId} className="text-sm font-semibold text-muted">Hanya pembuat task atau admin yang bisa mengubahnya.</p>}
        {archived && <p className="text-sm text-muted">Proyek ini diarsipkan: tautan publik tidak bisa dibuka selama diarsipkan.</p>}
        {on && share.url && <PublicLink url={share.url} copied={copied} onCopied={setCopied} />}
        <FormError message={error ?? loadError} />
        {loadError && (
          <Button variant="secondary" 
            className="self-start"
            onClick={() => {
              setLoadError(null); // the skeleton again, so the press shows
              setAttempt((n) => n + 1);
            }}
          >
            Coba lagi
          </Button>
        )}
        {!uploadsOff && (
          <section aria-labelledby={filesId} className="flex min-w-0 flex-col gap-1 border-t border-border pt-3">
            <h3 id={filesId} className="text-sm font-semibold">
              Lampiran yang ikut dibagikan
            </h3>
            <p className="text-sm text-muted">Lampiran yang ditambahkan nanti juga ikut.</p>
            {files.isError ? (
              <p role="alert" className="text-sm text-danger">
                Daftar lampiran belum bisa dimuat.
              </p>
            ) : (
              !!files.data?.length && (
                // Focusable: a keyboard scrolls it, to see all that is about to be published.
                <ul tabIndex={0} aria-labelledby={filesId} className="max-h-40 overflow-y-auto rounded-control border border-border">
                  {files.data.map((f) => (
                    <li key={f.id} className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm last:border-b-0">
                      <Paperclip aria-hidden className="size-4 shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{f.file_name}</span>
                      <span className="shrink-0 text-xs text-muted">{formatSize(f.size_bytes)}</span>
                    </li>
                  ))}
                </ul>
              )
            )}
          </section>
        )}
      </div>
    </Dialog>
  );
}
