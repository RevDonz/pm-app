"use client";

import { ChevronDown } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { acceptStatuses, defaultAcceptStatus, type AcceptInput } from "@/lib/intake";
import type { Cycle, Item, Status } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";

const select =
  "min-h-11 w-full appearance-none rounded-control border border-border-strong bg-surface pl-3 pr-9 text-base text-text transition-colors duration-150 ease-out hover:border-muted md:min-h-10 md:text-sm";

function Select({ id, value, onChange, children }: { id: string; value: string; onChange: (v: string) => void; children: React.ReactNode }) {
  return (
    <div className="relative">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={select}>
        {children}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
    </div>
  );
}

/**
 * "Terima {KEY} ke papan" (spec §5.5): the status it lands in (open
 * categories only, the first unstarted by default), "Tugaskan ke saya", and an
 * optional cycle (`cycles`: those not ended, lib/intake acceptCycles; no field
 * when there is none). `onAccept` resolves to an error message or null (the
 * caller closes the dialog).
 */
export function AcceptDialog({
  item,
  statuses,
  cycles,
  onAccept,
  onClose,
}: {
  item: Item;
  statuses: Status[];
  cycles: Cycle[];
  onAccept: (input: AcceptInput) => Promise<string | null>;
  onClose: () => void;
}) {
  const id = useId();
  const options = useMemo(() => acceptStatuses(statuses), [statuses]);
  const [statusId, setStatusId] = useState(() => defaultAcceptStatus(statuses) ?? "");
  const [mine, setMine] = useState(false);
  const [cycleId, setCycleId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy || !statusId) return;
    setBusy(true);
    setError(null);
    const err = await onAccept({ status_id: statusId, assign_to_me: mine, cycle_id: cycleId || null });
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()} title={`Terima ${item.key} ke papan`} description={item.title}>
      <form
        className="mt-4 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-status`} className="text-sm font-semibold text-text">
            Status
          </label>
          <Select id={`${id}-status`} value={statusId} onChange={setStatusId}>
            {options.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex min-h-11 items-center gap-3 md:min-h-9">
          <input id={`${id}-mine`} type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} className="size-5 accent-[var(--accent)]" />
          <label htmlFor={`${id}-mine`} className="text-sm font-semibold text-text">
            Tugaskan ke saya
          </label>
        </div>
        {cycles.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-cycle`} className="text-sm font-semibold text-text">
              Siklus
            </label>
            <Select id={`${id}-cycle`} value={cycleId} onChange={setCycleId}>
              <option value="">Tanpa siklus</option>
              {cycles.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </div>
        )}
        <FormError message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Batal
          </Button>
          <Button type="submit" loading={busy} disabled={!statusId}>
            Terima
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
