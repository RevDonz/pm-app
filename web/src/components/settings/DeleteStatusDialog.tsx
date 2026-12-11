"use client";

import { useId, useState } from "react";
import { ApiError } from "@/lib/api";
import { CATEGORY_LABEL, deleteMoveText, requiredBlock, validMoveTargets, type StatusUsage } from "@/lib/statuses";
import type { Status } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

const msg = (e: unknown) => (e instanceof ApiError ? e.message : "Status tidak bisa dihapus. Coba lagi.");

export interface DeleteStatusDialogProps {
  status: Status;
  /** The project's statuses now (the targets follow live changes). */
  statuses: Status[];
  /** Its usage; undefined while it is being counted. */
  usage: StatusUsage | undefined;
  /** Deletes, moving the tasks to `moveTo`; rejects with the api's error. The caller closes on success. */
  onDelete: (moveTo: string | null) => Promise<void>;
  onClose: () => void;
  /** Where the focus goes when the dialog closes (default: back to the trigger). */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Pengaturan proyek › Status › ⋯ › Hapus (spec §5.1). Its tasks move to a status
 * of the same category, or to any open status when this one is open (ruling
 * F7); the select offers nothing else. An empty status is deleted at once.
 * The api's own refusals (pending confirmation, required category, a target
 * gone meanwhile, an archived project) are shown in the dialog.
 */
export function DeleteStatusDialog({ status, statuses, usage, onDelete, onClose, onCloseAutoFocus }: DeleteStatusDialogProps) {
  const selectId = useId();
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = validMoveTargets(statuses, status);
  // A target deleted meanwhile falls back to the first one left.
  // Default: a status of the same category (the closest match), else the first valid one.
  const moveTo = targets.find((t) => t.id === pick)?.id ?? targets.find((t) => t.category === status.category)?.id ?? targets[0]?.id ?? null;
  const blocked = requiredBlock(statuses, status);
  const items = usage?.items ?? 0;
  const empty = usage !== undefined && items === 0;

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // An empty status still names a target when one exists: a deleted task keeps its status row (the api asks for one then).
      await onDelete(moveTo);
    } catch (err) {
      setError(msg(err));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} onCloseAutoFocus={onCloseAutoFocus} title={`Hapus status "${status.name}"?`}>
      <div className="mt-4 flex flex-col gap-4">
        {blocked ? (
          <p>
            {blocked} Tambahkan status {CATEGORY_LABEL[status.category]} lain dulu, lalu hapus yang ini.
          </p>
        ) : usage === undefined ? (
          <p role="status" className="text-muted">
            Menghitung task…
          </p>
        ) : empty ? (
          <p>Status ini kosong dan akan langsung dihapus.</p>
        ) : (
          <div className="flex flex-col gap-2">
            <label htmlFor={selectId} className="font-semibold">
              {deleteMoveText(items, usage.archived)}
            </label>
            <select
              id={selectId}
              value={moveTo ?? ""}
              onChange={(e) => setPick(e.target.value)}
              disabled={busy}
              className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10"
            >
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {!blocked && <FormError message={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          {blocked ? (
            <Button variant="secondary" onClick={onClose}>
              Tutup
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={onClose} disabled={busy}>
                Batal
              </Button>
              <Button variant="danger" onClick={() => void confirm()} loading={busy} disabled={usage === undefined}>
                {empty ? "Hapus" : "Hapus dan pindahkan"}
              </Button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
