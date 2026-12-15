"use client";

import { useEffect, useId, useRef, useState } from "react";
import { PublicLink, PublicSwitch } from "@/components/share/PublicLink";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Skeleton } from "@/components/ui/Skeleton";
import { apiErrorText } from "@/lib/api";
import { fetchShare, setShare, shareWarning, unconfirmed, type PageShare, type ShareSubPage } from "@/lib/pageShare";
import { pageTitle } from "@/lib/pages";
import type { PageMeta } from "@/lib/types";

export interface ShareDialogProps {
  page: PageMeta;
  /** Its parent page, when it is a sub-page. */
  parent: PageMeta | undefined;
  meId: string;
  /** How many sub-pages go with the link. */
  subPages: number;
  /** The page's creator or an admin. */
  canManage: boolean;
  archived: boolean;
  onClose: () => void;
  returnFocus: () => void;
}

/**
 * "Bagikan": the switch for the public link, the link itself, and who it reaches. A page with sub-pages is switched
 * on only after they were listed.
 */
export function ShareDialog({ page, parent, meId, subPages, canManage, archived, onClose, returnFocus }: ShareDialogProps) {
  const [share, setState] = useState<PageShare | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  // Why the sharing state could not be read; `attempt` reads it again.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Sub-pages waiting for the yes; `changed`: the list is not the one they were shown first.
  const [asking, setAsking] = useState<{ subs: ShareSubPage[]; changed: boolean } | null>(null);
  // Back from the question, the switch takes the focus again, once it is enabled (not while the link is switching).
  const toggle = useRef<HTMLInputElement>(null);
  const answered = useRef(false);
  useEffect(() => {
    if (!answered.current || asking || busy || !share) return;
    answered.current = false;
    toggle.current?.focus();
  }, [asking, busy, share]);
  // Only the newest answer counts: a read that started before a switch must not undo it on screen.
  const newest = useRef(0);
  const noteId = useId();

  // Again whenever the page changes: someone else may have switched it.
  useEffect(() => {
    const n = ++newest.current;
    const ctl = new AbortController();
    fetchShare(page.id, ctl.signal)
      .then((s) => {
        if (n !== newest.current) return;
        setState(s);
        setLoadError(null);
      })
      .catch((err) => {
        if (n !== newest.current || ctl.signal.aborted) return;
        // A later read that works must not pull the focus to the switch.
        answered.current = false;
        setLoadError(apiErrorText(err, "Gagal memuat status berbagi."));
      });
    return () => ctl.abort();
  }, [page.id, page.version, attempt]);

  const retry = () => {
    setLoadError(null);
    // The button goes away: the switch takes the focus once it is there.
    answered.current = true;
    setAttempt((n) => n + 1);
  };

  /** Runs one switch of the link; only its answer counts, not an older read's. */
  const run = async (failed: string, work: (show: (s: PageShare) => void) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(null);
    const n = ++newest.current;
    try {
      await work((s) => {
        if (n !== newest.current) return;
        setState(s);
        setLoadError(null); // newer than the read that failed
      });
    } catch (err) {
      const subs = unconfirmed(err);
      if (subs) setAsking({ subs, changed: true });
      else setError(apiErrorText(err, failed));
    } finally {
      setBusy(false);
    }
  };

  const flip = (on: boolean) =>
    run(on ? "Gagal membagikan halaman. Coba lagi." : "Gagal mematikan tautan. Coba lagi.", async (show) => {
      if (!on) return show(await setShare(page.id, false));
      // The list as it is now: it may be older than the dialog.
      const fresh = await fetchShare(page.id);
      show(fresh);
      if (fresh.subpages.length > 0 && !fresh.is_public) return setAsking({ subs: fresh.subpages, changed: false });
      show(await setShare(page.id, true));
    });

  const answer = (yes: boolean) => {
    const subs = asking!.subs;
    setAsking(null);
    answered.current = true;
    if (yes) void run("Gagal membagikan halaman. Coba lagi.", async (show) => show(await setShare(page.id, true, subs.map((s) => s.id))));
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
      {asking ? (
        <div className="mt-4 flex min-h-0 min-w-0 flex-col gap-3">
          <p className="font-semibold">
            {asking.subs.length} sub-halaman ini juga akan bisa dibaca publik
          </p>
          {asking.changed && (
            <p role="alert" className="text-sm text-danger">
              Daftar sub-halaman berubah. Periksa lagi.
            </p>
          )}
          {/* Focusable: a keyboard scrolls it, to see all that is about to be published. */}
          <ul tabIndex={0} aria-label="Sub-halaman yang ikut dibagikan" className="max-h-60 min-h-0 overflow-y-auto rounded-control border border-border">
            {asking.subs.map((s) => (
              <li key={s.id} className="border-b border-border px-3 py-2 text-sm break-words [overflow-wrap:anywhere] last:border-b-0">
                <span className="font-semibold">{pageTitle(s)}</span>
                {s.created_by !== meId && <span className="text-muted"> · dibuat oleh {s.created_by_name ?? "anggota lain"}</span>}
              </li>
            ))}
          </ul>
          <p className="text-sm text-muted">{shareWarning(asking.subs.length, false)}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" autoFocus onClick={() => answer(false)}>
              Batal
            </Button>
            <Button onClick={() => answer(true)}>Bagikan</Button>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex min-w-0 flex-col gap-3">
          {page.parent_id !== null && parent?.is_public && (
            <p className="rounded-control bg-bg px-3 py-2 text-sm break-words">
              Halaman ini sudah publik lewat halaman induk &quot;{pageTitle(parent)}&quot;. Pengaturan di sini tidak menutup tautan induk.
            </p>
          )}
          {share === null ? (
            !error && !loadError && (
              <div role="status" aria-busy="true">
                <span className="sr-only">Memuat…</span>
                <Skeleton className="h-11 rounded-control" />
              </div>
            )
          ) : (
            <PublicSwitch ref={toggle} checked={on} locked={locked} busy={busy} describedBy={noteId} onChange={(v) => void flip(v)} />
          )}
          <p id={noteId} className="text-sm text-muted">
            {shareWarning(subPages, page.parent_id !== null)}
          </p>
          {archived && <p className="text-sm text-muted">Proyek ini diarsipkan: tautan publik tidak bisa dibuka selama diarsipkan.</p>}
          {on && share.url && <PublicLink url={share.url} copied={copied} onCopied={setCopied} />}
          {note && <p className="text-sm text-muted">{note}</p>}
          <FormError message={error ?? loadError} />
          {loadError && (
            <Button variant="secondary" onClick={retry} className="self-start">
              Coba lagi
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}
