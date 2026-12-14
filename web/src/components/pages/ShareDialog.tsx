"use client";

import { Copy } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Skeleton } from "@/components/ui/Skeleton";
import { apiErrorText } from "@/lib/api";
import { fetchShare, setShare, shareWarning, type PageShare } from "@/lib/pageShare";
import { pageTitle } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";
import { copyText } from "./CopyTextButton";

export interface ShareDialogProps {
  page: PageMeta;
  /** Its parent page, when it is a sub-page. */
  parent: PageMeta | undefined;
  /** How many sub-pages go with the link. */
  subPages: number;
  /** The page's creator or an admin. */
  canManage: boolean;
  archived: boolean;
  onClose: () => void;
  returnFocus: () => void;
}

/** "Bagikan": the switch for the public link, the link itself, and who it reaches. */
export function ShareDialog({ page, parent, subPages, canManage, archived, onClose, returnFocus }: ShareDialogProps) {
  const [share, setState] = useState<PageShare | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  // Only the newest answer counts: a read that started before a switch must not undo it on screen.
  const newest = useRef(0);
  const linkId = useId();
  const noteId = useId();

  // Again whenever the page changes: someone else may have switched it.
  useEffect(() => {
    const n = ++newest.current;
    const ctl = new AbortController();
    fetchShare(page.id, ctl.signal)
      .then((s) => n === newest.current && setState(s))
      .catch((err) => {
        if (n === newest.current && !ctl.signal.aborted) setError(apiErrorText(err, "Gagal memuat status berbagi."));
      });
    return () => ctl.abort();
  }, [page.id, page.version]);

  const flip = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(null);
    const n = ++newest.current;
    try {
      const s = await setShare(page.id, on);
      if (n === newest.current) setState(s);
    } catch (err) {
      setError(apiErrorText(err, on ? "Gagal membagikan halaman. Coba lagi." : "Gagal mematikan tautan. Coba lagi."));
    } finally {
      setBusy(false);
    }
  };

  const on = share?.is_public === true;
  // Switching off stays possible in an archived project; switching on does not.
  const locked = !canManage || (archived && !on);
  const note = !canManage
    ? "Hanya pembuat halaman atau admin yang bisa mengubahnya."
    : on
      ? "Mematikan langsung menutup tautan. Menyalakan lagi membuat tautan baru."
      : null;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Bagikan halaman"
      description={`"${pageTitle(page)}"`}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
    >
      <div className="mt-4 flex min-w-0 flex-col gap-3">
        {page.parent_id !== null && parent?.is_public && (
          <p className="rounded-control bg-bg px-3 py-2 text-sm break-words">
            Halaman ini sudah publik lewat halaman induk &quot;{pageTitle(parent)}&quot;. Pengaturan di sini tidak menutup tautan induk.
          </p>
        )}
        {share === null ? (
          !error && (
            <div role="status" aria-busy="true">
              <span className="sr-only">Memuat…</span>
              <Skeleton className="h-11 rounded-control" />
            </div>
          )
        ) : (
          <label className={`flex min-h-11 items-center gap-3 ${locked ? "cursor-not-allowed opacity-70" : "cursor-pointer"}`}>
            <input
              type="checkbox"
              role="switch"
              checked={on}
              disabled={locked || busy}
              aria-describedby={noteId}
              onChange={(e) => void flip(e.target.checked)}
              className="size-5 accent-[var(--color-accent-text)]"
            />
            <span className="font-semibold">Bagikan ke publik</span>
          </label>
        )}
        <p id={noteId} className="text-sm text-muted">
          {shareWarning(subPages, page.parent_id !== null)}
        </p>
        {archived && <p className="text-sm text-muted">Proyek ini diarsipkan: tautan publik tidak bisa dibuka selama diarsipkan.</p>}
        {on && share.url && (
          <div className="flex min-w-0 flex-col gap-2">
            <label htmlFor={linkId} className="sr-only">
              Tautan publik
            </label>
            <input
              id={linkId}
              readOnly
              value={share.url}
              onFocus={(e) => e.target.select()}
              className="min-h-11 w-full min-w-0 rounded-control border border-border-strong bg-bg px-3 text-sm text-text md:min-h-9"
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="secondary" onClick={(e) => void copyText(share.url!, e.currentTarget.parentElement!).then(setCopied)}>
                <Copy aria-hidden className="size-4" />
                Salin tautan
              </Button>
              <p role="status" className="text-sm text-muted">
                {copied === null ? "" : copied ? "Tautan disalin." : "Gagal menyalin tautan. Pilih teksnya lalu salin."}
              </p>
            </div>
          </div>
        )}
        {note && <p className="text-sm text-muted">{note}</p>}
        <FormError message={error} />
      </div>
    </Dialog>
  );
}
