"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { cn } from "@/components/ui/cn";
import { ApiError, newMutationId, isProjectBusy } from "@/lib/api";
import { cycleErrorText, cycleLength, MAX_CYCLE_GOAL, MAX_CYCLE_NAME, validateCycleDraft, type CycleDraft, type CycleFieldErrors, type CycleForm } from "@/lib/cycles";
import type { Cycle } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { createCycle, deleteCycle, patchCycle, type CycleBody } from "./useCycleData";

export interface CycleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** Edit this cycle; absent: create one from `draft`. */
  cycle?: Cycle;
  /** The create defaults (defaultCycleDraft). */
  draft?: CycleDraft;
}

/** Phones get secondary dialogs as a sheet (global constraint), clear of the bottom system bar. */
export function useSheetProps() {
  const phone = useMediaQuery("(max-width: 767px)");
  return phone ? ({ variant: "sheet", className: "flex flex-col gap-4 overflow-y-auto p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))]" } as const) : ({ variant: "modal" } as const);
}

/** Buat siklus / Ubah siklus (spec §5.7): Nama, Mulai, Selesai, Tujuan, Simpan; a cycle_overlap shows under the dates. */
export function CycleDialog(props: CycleDialogProps) {
  const sheet = useSheetProps();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange} title={props.cycle ? "Ubah siklus" : "Buat siklus"} {...sheet}>
      {/* Mounted per opening: the fields start from the props every time. */}
      {props.open && <CycleFormBody {...props} />}
    </Dialog>
  );
}

const fieldClass = cn(
  "min-h-11 w-full rounded-control border bg-surface px-3 text-base text-text placeholder:text-muted",
  "transition-colors duration-150 ease-out md:min-h-10",
);

function CycleFormBody({ onOpenChange, projectId, cycle, draft }: CycleDialogProps) {
  const uid = useId();
  const [form, setForm] = useState<CycleForm>(() =>
    cycle
      ? { name: cycle.name, start_date: cycle.start_date, end_date: cycle.end_date, goal: cycle.goal ?? "" }
      : { name: draft?.name ?? "", start_date: draft?.start_date ?? "", end_date: draft?.end_date ?? "", goal: "" },
  );
  const [errors, setErrors] = useState<CycleFieldErrors>({});
  const [busy, setBusy] = useState(false);
  const set = (k: keyof CycleForm, v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => {
      const field = k === "start_date" || k === "end_date" ? "dates" : k;
      if (!e[field] && !e.form) return e;
      const next = { ...e };
      delete next[field];
      delete next.form;
      return next;
    });
  };
  const days = form.start_date && form.end_date ? cycleLength(form.start_date, form.end_date) : 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const local = validateCycleDraft(form);
    if (Object.keys(local).length) {
      setErrors(local);
      return;
    }
    const goal = form.goal.trim() || null;
    let body: CycleBody;
    if (cycle) {
      body = {};
      if (form.name.trim() !== cycle.name) body.name = form.name.trim();
      if (goal !== (cycle.goal ?? null)) body.goal = goal;
      if (form.start_date !== cycle.start_date) body.start_date = form.start_date;
      if (form.end_date !== cycle.end_date) body.end_date = form.end_date;
      if (Object.keys(body).length === 0) {
        onOpenChange(false);
        return;
      }
    } else {
      body = { name: form.name.trim(), start_date: form.start_date, end_date: form.end_date, ...(goal ? { goal } : {}) };
    }
    setBusy(true);
    setErrors({});
    try {
      // The store gets the cycle from its echo (cycle.created / cycle.updated).
      if (cycle) await patchCycle(cycle.id, body);
      else await createCycle(projectId, body);
      onOpenChange(false);
    } catch (err) {
      setErrors(cycleErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  const datesId = `${uid}-dates`;
  const goalId = `${uid}-goal`;
  return (
    <form onSubmit={submit} className="mt-4 flex flex-col gap-4 max-md:flex-1" noValidate>
      <Input
        label="Nama"
        value={form.name}
        maxLength={MAX_CYCLE_NAME * 2}
        autoComplete="off"
        autoFocus
        onChange={(e) => set("name", e.target.value)}
        error={errors.name}
      />
      <fieldset className="flex flex-col gap-1" aria-describedby={errors.dates ? `${datesId}-error` : `${datesId}-hint`}>
        <legend className="sr-only">Tanggal siklus</legend>
        <div className="grid grid-cols-2 gap-3">
          {(["start_date", "end_date"] as const).map((k) => (
            <div key={k} className="flex min-w-0 flex-col gap-1">
              <label htmlFor={`${uid}-${k}`} className="text-sm font-semibold text-text">
                {k === "start_date" ? "Mulai" : "Selesai"}
              </label>
              <input
                id={`${uid}-${k}`}
                type="date"
                value={form[k]}
                min={k === "end_date" ? form.start_date || undefined : undefined}
                aria-invalid={errors.dates ? true : undefined}
                onChange={(e) => set(k, e.target.value)}
                className={cn(fieldClass, errors.dates ? "border-danger" : "border-border-strong hover:border-muted")}
              />
            </div>
          ))}
        </div>
        {errors.dates ? (
          <p id={`${datesId}-error`} role="alert" className="text-xs font-semibold text-danger">
            {errors.dates}
          </p>
        ) : (
          <p id={`${datesId}-hint`} className="text-xs text-muted">
            {days >= 1 ? `${days} hari, tanggal mulai dan selesai ikut dihitung.` : "Siklus berlangsung 1–60 hari."}
          </p>
        )}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor={goalId} className="text-sm font-semibold text-text">
          Tujuan <span className="font-normal text-muted">(opsional)</span>
        </label>
        <textarea
          id={goalId}
          rows={3}
          value={form.goal}
          maxLength={MAX_CYCLE_GOAL * 2}
          placeholder="Apa yang ingin dicapai?"
          aria-invalid={errors.goal ? true : undefined}
          aria-describedby={errors.goal ? `${goalId}-error` : undefined}
          onChange={(e) => set("goal", e.target.value)}
          className={cn(fieldClass, "resize-y py-2", errors.goal ? "border-danger" : "border-border-strong hover:border-muted")}
        />
        {errors.goal && (
          <p id={`${goalId}-error`} role="alert" className="text-xs font-semibold text-danger">
            {errors.goal}
          </p>
        )}
      </div>
      <FormError message={errors.form ?? null} />
      <div className="flex justify-end gap-2 max-md:mt-auto">
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
          Batal
        </Button>
        <Button type="submit" loading={busy}>
          Simpan
        </Button>
      </div>
    </form>
  );
}

/** "Hapus siklus {nama}?" — the tasks stay, only detached (spec §5.7, ruling F29). */
export function DeleteCycleDialog({ open, onOpenChange, cycle, onDeleted }: { open: boolean; onOpenChange: (open: boolean) => void; cycle: Cycle; onDeleted: () => void }) {
  const sheet = useSheetProps();
  const busy = useRef(false);
  return (
    <Dialog open={open} onOpenChange={(o) => !busy.current && onOpenChange(o)} title={`Hapus siklus ${cycle.name}?`} description="Task di dalamnya tidak dihapus, hanya dilepas dari siklus." {...sheet}>
      {/* Mounted per opening: no old error, and a fresh mutation id (a retry within one opening reuses it). */}
      {open && <DeleteBody cycle={cycle} busyRef={busy} onClose={() => onOpenChange(false)} onDeleted={onDeleted} />}
    </Dialog>
  );
}

function DeleteBody({ cycle, busyRef, onClose, onDeleted }: { cycle: Cycle; busyRef: { current: boolean }; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cmid] = useState(newMutationId);
  async function confirm() {
    setBusy(true);
    busyRef.current = true;
    setError(null);
    try {
      await deleteCycle(cycle.id, cmid);
      busyRef.current = false;
      onDeleted();
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      setError(err instanceof ApiError && ((err.status >= 400 && err.status < 500) || isProjectBusy(err)) ? err.message : "Gagal menghapus siklus. Coba lagi.");
    }
  }
  return (
    <div className="mt-4 flex flex-col gap-4 max-md:flex-1">
      <FormError message={error} />
      <div className="flex justify-end gap-2 max-md:mt-auto">
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          Batal
        </Button>
        <Button variant="danger" onClick={() => void confirm()} loading={busy}>
          Hapus siklus
        </Button>
      </div>
    </div>
  );
}
