"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { moveDuePatch } from "@/lib/calendar";
import { parseDueInput } from "@/lib/itemFields";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";
import { formatDayMonth } from "@/lib/wib";

export interface DateMoveDialogProps {
  item: Item;
  sync: ProjectSync;
  onMove: (item: Item, due: string) => void;
  onClose: () => void;
  /** The dialog is gone: place the focus. */
  returnFocus: () => void;
}

/** "Pindah ke tanggal…" and "Atur tenggat…" (spec §5.3): what a drag does, with a date input. */
export function DateMoveDialog({ item, sync, onMove, onClose, returnFocus }: DateMoveDialogProps) {
  // The live task: its start date may change while this is open, or the task may go away.
  const live = useSyncExternalStore(sync.subscribe, () => sync.getState().items.get(item.id));
  const gone = !live;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [opened] = useState(item.due_date ?? "");
  const [value, setValue] = useState(opened);
  const [error, setError] = useState<string | null>(null);
  const due = parseDueInput(value);
  const start = live && due.ok && due.value ? moveDuePatch(live, due.value).shiftedStart : null;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!due.ok || !due.value || input.current?.validity.badInput) {
      setError("Tanggal belum lengkap.");
      input.current?.focus();
      return;
    }
    // Untouched: a change of mind. Never write the old date back over someone else's move.
    if (due.value === opened) return onClose();
    onMove(item, due.value);
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={item.due_date ? `Pindah ${item.key} ke tanggal` : `Atur tenggat ${item.key}`}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
    >
      <form onSubmit={submit} noValidate className="mt-3 flex flex-col gap-3">
        <p className="truncate text-sm text-muted">{item.title}</p>
        <div className="flex flex-col gap-1">
          <label htmlFor={id} className="text-sm font-semibold">
            Tenggat
          </label>
          <input
            ref={input}
            id={id}
            type="date"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-note`}
            className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text aria-invalid:border-danger md:min-h-9"
          />
          <div id={`${id}-note`} role="status" className="text-xs empty:hidden">
            {error ? <span className="font-semibold text-danger">{error}</span> : start ? <span className="text-muted">Tanggal mulai ikut dipindah ke {formatDayMonth(start)}.</span> : null}
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Batal
          </Button>
          <Button type="submit">Simpan</Button>
        </div>
      </form>
    </Dialog>
  );
}
