"use client";

import { RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { ApiError, newMutationId } from "@/lib/api";
import type { Cycle } from "@/lib/types";
import { useSheetProps } from "./CycleDialog";
import { carryOver } from "./useCycleData";

/**
 * On an ended cycle with unfinished tasks (spec §5.7): "Siklus ini sudah
 * berakhir. {n} task belum selesai." + Pindahkan ke…, which asks for the
 * target (a running or upcoming cycle) and confirms. The api moves every task
 * of the cycle that is not done or cancelled (awaiting confirmation moves too).
 * `canMove` false (archived project): the note without the action.
 */
export function CarryOverBanner({
  cycle,
  openCount,
  targets,
  canMove,
  onMoved,
}: {
  cycle: Cycle;
  openCount: number;
  targets: Cycle[];
  canMove: boolean;
  onMoved: (moved: number, target: Cycle) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Task belum selesai" className="flex flex-wrap items-center gap-3 rounded-card border border-border bg-warning-bg px-4 py-3 text-warning-fg">
      <p className="min-w-0 flex-1 text-base font-semibold">
        Siklus ini sudah berakhir. {openCount} task belum selesai.
      </p>
      {canMove && (
        <Button variant="secondary" onClick={() => setOpen(true)} className="max-md:w-full">
          <RefreshCw aria-hidden className="size-4" />
          Pindahkan ke…
        </Button>
      )}
      <CarryOverDialog open={open} onOpenChange={setOpen} cycle={cycle} openCount={openCount} targets={targets} onMoved={onMoved} />
    </section>
  );
}

function CarryOverDialog({
  open,
  onOpenChange,
  cycle,
  openCount,
  targets,
  onMoved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cycle: Cycle;
  openCount: number;
  targets: Cycle[];
  onMoved: (moved: number, target: Cycle) => void;
}) {
  const sheet = useSheetProps();
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Pindahkan task yang belum selesai" {...sheet}>
      {open && <CarryOverForm onOpenChange={onOpenChange} cycle={cycle} openCount={openCount} targets={targets} onMoved={onMoved} />}
    </Dialog>
  );
}

function CarryOverForm({ onOpenChange, cycle, openCount, targets, onMoved }: Omit<Parameters<typeof CarryOverDialog>[0], "open">) {
  const id = useId();
  const [to, setTo] = useState(targets[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One mutation id per opening: a retry after a lost answer is the same move ({"moved":0} the second time).
  const [cmid] = useState(newMutationId);
  const target = targets.find((t) => t.id === to);

  async function move() {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const res = await carryOver(cycle.id, target.id, cmid);
      onOpenChange(false);
      onMoved(res.moved, target);
    } catch (err) {
      setError(err instanceof ApiError && err.status >= 400 && err.status < 500 ? err.message : "Gagal memindahkan task. Coba lagi.");
    } finally {
      setBusy(false);
    }
  }

  if (targets.length === 0) {
    return (
      <div className="mt-4 flex flex-col gap-4">
        <p className="text-base text-text">Belum ada siklus yang berjalan atau akan datang. Buat siklus baru dulu, lalu pindahkan task ke sana.</p>
        <div className="flex justify-end">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Tutup
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-4 flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-semibold text-text">
          Siklus tujuan
        </label>
        <select
          id={id}
          value={to}
          disabled={busy}
          onChange={(e) => setTo(e.target.value)}
          className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base text-text md:min-h-10"
        >
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      <p className="text-sm text-muted">
        {openCount} task yang belum selesai di {cycle.name} akan dipindah ke {target?.name}. Task yang sudah selesai tetap di {cycle.name}, dan grafiknya tidak berubah.
      </p>
      <FormError message={error} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
          Batal
        </Button>
        <Button onClick={() => void move()} loading={busy}>
          Pindahkan {openCount} task
        </Button>
      </div>
    </div>
  );
}
