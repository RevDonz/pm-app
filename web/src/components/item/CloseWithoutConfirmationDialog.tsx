"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import type { MoveExtras } from "@/components/board/useMoveItem";
import { checkCloseReason, noteLength, REASON_MAX } from "@/lib/requester";
import type { Item } from "@/lib/types";

/** "Tutup tanpa konfirmasi": the task goes to Done at once, with a reason that is kept in the activity log. */
export function CloseWithoutConfirmationDialog({ item, onResolve }: { item: Item; onResolve: (extras: MoveExtras | null) => void }) {
  const id = useId();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const r = checkCloseReason(reason);
    if (!r.ok) return setError(r.error);
    onResolve({ close_without_confirmation_reason: r.value });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onResolve(null)}
      title="Tutup tanpa konfirmasi"
      description={`${item.key} akan langsung ditutup sebagai selesai tanpa menunggu pemohon. Alasan ini dicatat di aktivitas.`}
    >
      <form
        noValidate
        className="mt-4 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor={id} className="text-sm font-semibold text-text">
            Alasan
          </label>
          <textarea
            id={id}
            value={reason}
            rows={3}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => {
              setReason(e.target.value);
              setError(null);
            }}
            className="min-h-24 w-full rounded-control border border-border-strong bg-surface px-3 py-2 text-base text-text"
          />
          <div className="flex justify-between gap-2 text-xs">
            {error ? (
              <p id={`${id}-error`} role="alert" className="font-semibold text-danger">
                {error}
              </p>
            ) : (
              <span />
            )}
            <span className="text-muted">
              {noteLength(reason)}/{REASON_MAX}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => onResolve(null)}>
            Batal
          </Button>
          <Button type="submit" variant="danger">
            Tutup tanpa konfirmasi
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
