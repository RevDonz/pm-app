"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { cn } from "@/components/ui/cn";
import { ApiError, newMutationId } from "@/lib/api";
import { MAX_MODULE_DESCRIPTION, MAX_MODULE_NAME, moduleErrorText, validateModuleDraft, type ModuleFieldErrors, type ModuleForm } from "@/lib/modules";
import type { Member, Module } from "@/lib/types";
import { createModule, deleteModule, patchModule, type ModuleBody } from "./useModuleData";

export interface ModuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  members: Member[];
  /** Edit this module; absent: create one. */
  module?: Module;
  onSaved?: (m: Module) => void;
}

/** Buat modul / Ubah modul (spec §5.8): Nama, Deskripsi, Penanggung jawab, Mulai, Target; Simpan. */
export function ModuleDialog(props: ModuleDialogProps) {
  const sheet = useSheetProps();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange} title={props.module ? "Ubah modul" : "Buat modul"} {...sheet}>
      {/* Mounted per opening: the fields start from the props every time. */}
      {props.open && <ModuleFormBody {...props} />}
    </Dialog>
  );
}

const fieldClass = cn(
  "min-h-11 w-full rounded-control border bg-surface px-3 text-base text-text placeholder:text-muted",
  "transition-colors duration-150 ease-out md:min-h-10",
);
const border = (bad: unknown) => (bad ? "border-danger" : "border-border-strong hover:border-muted");

function ModuleFormBody({ onOpenChange, projectId, members, module, onSaved }: ModuleDialogProps) {
  const uid = useId();
  const [form, setForm] = useState<ModuleForm>(() => ({
    name: module?.name ?? "",
    description: module?.description ?? "",
    lead_user_id: module?.lead_user_id ?? "",
    start_date: module?.start_date ?? "",
    target_date: module?.target_date ?? "",
  }));
  const [errors, setErrors] = useState<ModuleFieldErrors>({});
  const [busy, setBusy] = useState(false);
  const sorted = [...members].sort((a, b) => a.name.localeCompare(b.name, "id"));

  const set = (k: keyof ModuleForm, v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => {
      const field = k === "start_date" || k === "target_date" ? "dates" : k === "lead_user_id" ? "lead" : k;
      if (!e[field] && !e.form) return e;
      const next = { ...e };
      delete next[field];
      delete next.form;
      return next;
    });
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    const local = validateModuleDraft(form);
    if (Object.keys(local).length) {
      setErrors(local);
      return;
    }
    const name = form.name.trim();
    const description = form.description.trim() || null;
    const lead = form.lead_user_id || null;
    const start = form.start_date || null;
    const target = form.target_date || null;
    let body: ModuleBody;
    if (module) {
      // PATCH sends only what changed.
      body = {};
      if (name !== module.name) body.name = name;
      if (description !== (module.description ?? null)) body.description = description;
      if (lead !== (module.lead_user_id ?? null)) body.lead_user_id = lead;
      if (start !== (module.start_date ?? null)) body.start_date = start;
      if (target !== (module.target_date ?? null)) body.target_date = target;
      if (Object.keys(body).length === 0) {
        onOpenChange(false);
        return;
      }
    } else {
      body = { name, ...(description ? { description } : {}), ...(lead ? { lead_user_id: lead } : {}), ...(start ? { start_date: start } : {}), ...(target ? { target_date: target } : {}) };
    }
    setBusy(true);
    setErrors({});
    try {
      const saved = module ? await patchModule(module.id, body) : await createModule(projectId, body);
      onOpenChange(false);
      onSaved?.(saved);
    } catch (err) {
      setErrors(moduleErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  const descId = `${uid}-description`;
  const leadId = `${uid}-lead`;
  const datesId = `${uid}-dates`;
  return (
    <form onSubmit={submit} className="mt-4 flex flex-col gap-4 max-md:flex-1" noValidate>
      <Input
        label="Nama"
        value={form.name}
        maxLength={MAX_MODULE_NAME * 2}
        autoComplete="off"
        autoFocus
        placeholder="Mis. Pembayaran"
        onChange={(e) => set("name", e.target.value)}
        error={errors.name}
      />
      <div className="flex flex-col gap-1">
        <label htmlFor={descId} className="text-sm font-semibold text-text">
          Deskripsi <span className="font-normal text-muted">(opsional)</span>
        </label>
        <textarea
          id={descId}
          rows={3}
          value={form.description}
          maxLength={MAX_MODULE_DESCRIPTION * 2}
          aria-invalid={errors.description ? true : undefined}
          aria-describedby={errors.description ? `${descId}-error` : undefined}
          onChange={(e) => set("description", e.target.value)}
          className={cn(fieldClass, "resize-y py-2", border(errors.description))}
        />
        {errors.description && (
          <p id={`${descId}-error`} role="alert" className="text-xs font-semibold text-danger">
            {errors.description}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={leadId} className="text-sm font-semibold text-text">
          Penanggung jawab <span className="font-normal text-muted">(opsional)</span>
        </label>
        <select
          id={leadId}
          value={form.lead_user_id}
          aria-invalid={errors.lead ? true : undefined}
          aria-describedby={errors.lead ? `${leadId}-error` : undefined}
          onChange={(e) => set("lead_user_id", e.target.value)}
          className={cn(fieldClass, border(errors.lead))}
        >
          <option value="">Belum ada</option>
          {sorted.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        {errors.lead && (
          <p id={`${leadId}-error`} role="alert" className="text-xs font-semibold text-danger">
            {errors.lead}
          </p>
        )}
      </div>
      <fieldset className="flex flex-col gap-1" aria-describedby={errors.dates ? `${datesId}-error` : undefined}>
        <legend className="sr-only">Tanggal modul</legend>
        <div className="grid grid-cols-2 gap-3">
          {(["start_date", "target_date"] as const).map((k) => (
            <div key={k} className="flex min-w-0 flex-col gap-1">
              <label htmlFor={`${uid}-${k}`} className="text-sm font-semibold text-text">
                {k === "start_date" ? "Mulai" : "Target"} <span className="font-normal text-muted">(opsional)</span>
              </label>
              <input
                id={`${uid}-${k}`}
                type="date"
                value={form[k]}
                min={k === "target_date" ? form.start_date || undefined : undefined}
                aria-invalid={errors.dates ? true : undefined}
                onChange={(e) => set(k, e.target.value)}
                className={cn(fieldClass, border(errors.dates))}
              />
            </div>
          ))}
        </div>
        {errors.dates && (
          <p id={`${datesId}-error`} role="alert" className="text-xs font-semibold text-danger">
            {errors.dates}
          </p>
        )}
      </fieldset>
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

/** "Hapus modul {nama}?" — "Task tidak ikut terhapus." (spec §5.8; the api drops the memberships, F28). */
export function DeleteModuleDialog({ open, onOpenChange, module, onDeleted }: { open: boolean; onOpenChange: (open: boolean) => void; module: Module; onDeleted: () => void }) {
  const sheet = useSheetProps();
  const busy = useRef(false);
  return (
    <Dialog open={open} onOpenChange={(o) => !busy.current && onOpenChange(o)} title={`Hapus modul ${module.name}?`} description="Task tidak ikut terhapus." {...sheet}>
      {/* Mounted per opening: no old error, and a fresh mutation id (a retry within one opening reuses it). */}
      {open && <DeleteBody module={module} busyRef={busy} onClose={() => onOpenChange(false)} onDeleted={onDeleted} />}
    </Dialog>
  );
}

function DeleteBody({ module, busyRef, onClose, onDeleted }: { module: Module; busyRef: { current: boolean }; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cmid] = useState(newMutationId);
  async function confirm() {
    setBusy(true);
    busyRef.current = true;
    setError(null);
    try {
      await deleteModule(module.id, cmid);
      busyRef.current = false;
      onDeleted();
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      setError(err instanceof ApiError && err.status >= 400 && err.status < 500 ? err.message : "Gagal menghapus modul. Coba lagi.");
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
          Hapus modul
        </Button>
      </div>
    </div>
  );
}
