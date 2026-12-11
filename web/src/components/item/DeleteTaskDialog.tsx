"use client";

import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import type { Item } from "@/lib/types";

/** A delete being confirmed: the task, the request in flight, its error. */
export interface DeleteTaskState {
  item: Item;
  busy: boolean;
  error: string | null;
}

/**
 * "Hapus KEY?": the one confirm for deleting a task, from the panel's menu and
 * from the palette. Closing it (Esc, Batal) is refused while the request runs.
 */
export function DeleteTaskDialog({
  state,
  onCancel,
  onConfirm,
  onCloseAutoFocus,
}: {
  state: DeleteTaskState | null;
  onCancel: () => void;
  onConfirm: () => void;
  /** Where focus goes when it closes (the palette's has no trigger to go back to). */
  onCloseAutoFocus?: (e: Event) => void;
}) {
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => !open && !state?.busy && onCancel()}
      title={state ? `Hapus ${state.item.key}?` : "Hapus task?"}
      description="Task akan hilang dari papan untuk semua orang."
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {state?.error && (
        <p role="alert" className="mt-3 rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
          {state.error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="secondary" disabled={state?.busy} onClick={onCancel}>
          Batal
        </Button>
        <Button variant="danger" loading={state?.busy} onClick={onConfirm}>
          Hapus
        </Button>
      </div>
    </Dialog>
  );
}
