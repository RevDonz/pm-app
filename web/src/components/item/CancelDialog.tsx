"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import type { MoveExtras } from "@/components/board/useMoveItem";
import { requestersOf } from "@/lib/requesters";
import type { Item } from "@/lib/types";

/** Cancelling a task that has a requester: tell them or not (told by default). */
export function CancelDialog({ item, onResolve }: { item: Item; onResolve: (extras: MoveExtras | null) => void }) {
  const id = useId();
  const [notify, setNotify] = useState(true);
  const many = requestersOf(item).length > 1;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onResolve(null)}
      title="Batalkan task?"
      description={many ? `${item.key} punya ${requestersOf(item).length} pemohon.` : `${item.key} punya pemohon (${item.requester?.email ?? ""}).`}
    >
      <div className="mt-4 flex flex-col gap-4">
        <div className="flex min-h-11 items-center gap-3">
          <input id={id} type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} className="size-5 accent-[var(--accent)]" />
          <label htmlFor={id} className="text-sm font-semibold text-text">
            {many ? "Beri tahu semua pemohon" : "Beri tahu pemohon"}
          </label>
        </div>
        <p className="-mt-2 text-sm text-muted">{many ? "Semua pemohon" : "Pemohon"} akan menerima email bahwa permintaan dibatalkan.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => onResolve(null)}>
            Kembali
          </Button>
          <Button variant="danger" onClick={() => onResolve({ notify_requester: notify })}>
            Batalkan task
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
