"use client";

import { useId, useState, type FormEvent } from "react";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { customRangeError, MAX_RANGE_DAYS } from "@/lib/analytics";

interface Props {
  open: boolean;
  onClose: () => void;
  /** The range on screen: where the two dates start from. */
  from: string;
  to: string;
  onApply: (from: string, to: string) => void;
  /** Gives the focus back to the control that opened it. */
  returnFocus: () => void;
}

/** "Pilih tanggal…" (spec §5.5): two dates, checked when applied; the reason stands under them. */
export function CustomRangeDialog(props: Props) {
  const sheet = useSheetProps();
  return (
    <Dialog
      open={props.open}
      onOpenChange={(o) => !o && props.onClose()}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        props.returnFocus();
      }}
      title="Pilih tanggal"
      {...sheet}
    >
      {/* Mounted per opening: the dates start from the range on screen every time. */}
      {props.open && <Form {...props} />}
    </Dialog>
  );
}

function Form({ from, to, onApply, onClose }: Props) {
  const id = useId();
  const [dates, setDates] = useState({ from, to });
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const wrong = customRangeError(dates.from, dates.to);
    if (wrong) return setError(wrong);
    onApply(dates.from, dates.to);
    onClose();
  };
  return (
    <form onSubmit={submit} noValidate className="mt-4 flex flex-col gap-4 max-md:flex-1">
      <fieldset className="flex flex-col gap-1" aria-describedby={`${id}-text`}>
        <legend className="sr-only">Rentang tanggal</legend>
        <div className="grid grid-cols-2 gap-3">
          {(["from", "to"] as const).map((k) => (
            <div key={k} className="flex min-w-0 flex-col gap-1">
              <label htmlFor={`${id}-${k}`} className="text-sm font-semibold text-text">
                {k === "from" ? "Dari" : "Sampai"}
              </label>
              <input
                id={`${id}-${k}`}
                type="date"
                value={dates[k]}
                aria-invalid={error ? true : undefined}
                onChange={(e) => {
                  setDates((d) => ({ ...d, [k]: e.target.value }));
                  setError(null);
                }}
                className={cn("min-h-11 w-full rounded-control border bg-surface px-3 text-base text-text md:min-h-10", error ? "border-danger" : "border-border-strong hover:border-muted")}
              />
            </div>
          ))}
        </div>
        {error ? (
          <p id={`${id}-text`} role="alert" className="text-xs font-semibold text-danger">
            {error}
          </p>
        ) : (
          <p id={`${id}-text`} className="text-xs text-muted">
            Paling lama {MAX_RANGE_DAYS} hari, kedua tanggal ikut dihitung.
          </p>
        )}
      </fieldset>
      <div className="flex justify-end gap-2 max-md:mt-auto">
        <Button variant="secondary" onClick={onClose}>
          Batal
        </Button>
        <Button type="submit">Terapkan</Button>
      </div>
    </form>
  );
}
