"use client";

import { useState } from "react";
import { ApiError } from "@/lib/api";
import { archiveColumn, archiveColumnResultText, type ColumnArchiveResult } from "@/lib/archive";
import { showSnackbar } from "@/lib/snackbar";
import type { Status } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";

export const ARCHIVE_COLUMN_FAILED = "Gagal mengarsipkan task di kolom ini";

/**
 * "Arsipkan semua di kolom ini…" of a Selesai/Dibatalkan column (spec §5.3):
 * "Arsipkan {n} task di kolom {nama}?" — Batal / Arsipkan. The api archives
 * every eligible task of the status (the filter does not narrow it) and skips
 * parents with an unfinished sub-task. With some skipped the result stays in
 * the dialog ("45 diarsipkan. 3 dilewati karena sub-task belum selesai.");
 * otherwise the dialog closes and the snackbar says how many went. The cards
 * leave the board with the echoes (or one resync above 100).
 */
export function ArchiveColumnDialog({
  projectId,
  status,
  count,
  onClose,
}: {
  projectId: string;
  /** The column being archived; null: closed. */
  status: Status | null;
  /** Tasks in the column (the whole store, not the filtered view). */
  count: number;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ColumnArchiveResult | null>(null);
  // The column the dialog was opened on: a new one starts clean.
  const [shownFor, setShownFor] = useState<string | null>(null);
  // The count as it was when the dialog opened (cards leaving with the echoes must not change the question).
  const [asked, setAsked] = useState(count);
  const statusId = status?.id ?? null;
  if (statusId !== shownFor) {
    setShownFor(statusId);
    if (statusId !== null) {
      setAsked(count);
      setBusy(false);
      setError(null);
      setResult(null);
    }
  }
  // Kept while closing: the title stays put, and focus goes back to this column.
  const [last, setLast] = useState<Status | null>(status);
  if (status && status !== last) setLast(status);

  const close = () => {
    if (!busy) onClose();
  };

  const run = async () => {
    if (!status || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await archiveColumn(projectId, status.id);
      if (r.skipped > 0) {
        setResult(r);
      } else {
        onClose();
        showSnackbar({ text: archiveColumnResultText(r), statusId: status.id });
      }
    } catch (err) {
      setError(err instanceof ApiError && err.status !== 0 ? err.message : ARCHIVE_COLUMN_FAILED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={status !== null}
      onOpenChange={(open) => !open && close()}
      title={last ? `Arsipkan ${asked} task di kolom ${last.name}?` : "Arsipkan task?"}
      description="Task tetap bisa dicari dan dipulihkan dari halaman Arsip."
      onCloseAutoFocus={(e) => {
        // Back to the column (its menu button may be gone with the cards); the heading always stays.
        if (!last) return;
        const heading = document.querySelector<HTMLElement>(`[data-column-heading="${CSS.escape(last.id)}"]`);
        if (heading) {
          e.preventDefault();
          heading.focus();
        }
      }}
    >
      {result ? (
        <p role="status" data-archive-result className="mt-3 rounded-control bg-bg px-3 py-2 text-sm font-semibold text-text">
          {archiveColumnResultText(result)}
        </p>
      ) : (
        error && (
          <p role="alert" className="mt-3 rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
            {error}
          </p>
        )
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {result ? (
          <Button onClick={onClose}>Tutup</Button>
        ) : (
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Batal
            </Button>
            <Button loading={busy} onClick={() => void run()}>
              Arsipkan
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}
