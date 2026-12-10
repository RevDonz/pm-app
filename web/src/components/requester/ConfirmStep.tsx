"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/Button";

/** "Yakin sudah sesuai?" inline step. Takes focus on open; Batal returns focus to the trigger (the parent's job). */
export function ConfirmStep({ busy, onYes, onCancel }: { busy: boolean; onYes: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div ref={ref} tabIndex={-1} role="group" aria-labelledby="confirm-h" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card outline-offset-4">
      <p id="confirm-h" className="text-xl font-bold">
        Yakin sudah sesuai?
      </p>
      <p className="text-base text-muted">Setelah ini permintaan ditandai selesai.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button size="lg" loading={busy} disabled={busy} onClick={onYes} className="text-lg sm:flex-1">
          Ya, sudah sesuai
        </Button>
        <Button size="lg" variant="secondary" disabled={busy} onClick={onCancel} className="text-lg sm:flex-1">
          Batal
        </Button>
      </div>
    </div>
  );
}
