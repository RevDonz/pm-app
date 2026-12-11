"use client";

import { useState, type FormEvent } from "react";
import { MAX_VIEW_NAME, MAX_VIEWS } from "@/lib/views";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { viewErrorText } from "./useSavedViews";

export type SaveViewMode = "create" | "rename" | "share";

const TITLE: Record<SaveViewMode, string> = {
  create: "Simpan tampilan",
  rename: "Ganti nama tampilan",
  share: "Bagikan ke tim",
};

export interface SaveViewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: SaveViewMode;
  initialName?: string;
  /** A first error to show (a failed "Bagikan ke tim" opens the dialog with it). */
  initialError?: string | null;
  /** Shared views can be written (not in an archived project). */
  canShare: boolean;
  /** 50 shared / 50 personal views already. */
  sharedFull: boolean;
  personalFull: boolean;
  /** Filter values the project no longer knows, left out of the saved view. */
  dropped?: number;
  /** The filter is over the api's 8 KB. */
  tooBig?: boolean;
  /** Saves; a rejection's message is shown (the api's Indonesian text). */
  onSubmit: (name: string, shared: boolean) => Promise<unknown>;
}

/** Nama + "Bagikan ke semua anggota proyek" (off) + Simpan (spec §5.9); also renames and names a shared copy. */
export function SaveViewDialog(props: SaveViewDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange} title={TITLE[props.mode]}>
      {/* Mounted per opening: the fields start from the props every time. */}
      {props.open && <SaveViewForm {...props} />}
    </Dialog>
  );
}

function SaveViewForm({ onOpenChange, mode, initialName = "", initialError = null, canShare, sharedFull, personalFull, dropped = 0, tooBig = false, onSubmit }: SaveViewDialogProps) {
  const [name, setName] = useState(initialName);
  const [shared, setShared] = useState(mode === "share");
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(initialError);
  const scopeShared = mode === "share" || (mode === "create" && shared);
  const full = mode !== "rename" && (scopeShared ? sharedFull : personalFull);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if ([...n].length < 1) {
      setNameError("Isi nama tampilan.");
      return;
    }
    if ([...n].length > MAX_VIEW_NAME) {
      setNameError(`Nama tampilan maksimal ${MAX_VIEW_NAME} karakter.`);
      return;
    }
    setNameError(null);
    setFormError(null);
    setBusy(true);
    try {
      await onSubmit(n, scopeShared);
      onOpenChange(false);
    } catch (err) {
      setFormError(viewErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-4 flex flex-col gap-4" noValidate>
      <Input
        label="Nama"
        value={name}
        maxLength={MAX_VIEW_NAME * 2}
        autoFocus
        autoComplete="off"
        onChange={(e) => setName(e.target.value)}
        error={nameError}
        placeholder="Misalnya: Bug saya minggu ini"
      />
      {mode === "create" && (
        <label className={`flex min-h-11 items-start gap-3 py-1 ${canShare ? "cursor-pointer" : "cursor-not-allowed opacity-70"}`}>
          <input
            type="checkbox"
            role="switch"
            checked={shared}
            disabled={!canShare}
            onChange={(e) => setShared(e.target.checked)}
            className="mt-1 size-5 accent-[var(--color-accent-text)]"
          />
          <span className="flex flex-col">
            <span className="font-semibold">Bagikan ke semua anggota proyek</span>
            <span className="text-sm text-muted">
              {canShare ? "Semua anggota bisa memakai dan mengubahnya." : "Proyek ini diarsipkan: hanya tampilan pribadi yang bisa disimpan."}
            </span>
          </span>
        </label>
      )}
      {mode === "share" && <p className="text-sm text-muted">Salinan bersama akan dibuat; tampilan pribadi Anda tetap ada. Semua anggota bisa memakai dan mengubahnya.</p>}
      {mode !== "rename" && dropped > 0 && (
        <p className="text-sm text-muted">{dropped} pilihan filter tidak ikut disimpan karena sudah dihapus dari proyek ini.</p>
      )}
      {mode !== "rename" && tooBig && <p className="rounded-control bg-bg px-3 py-2 text-sm text-muted">Filter terlalu besar untuk disimpan. Kurangi pilihannya dulu.</p>}
      {/* A note, not an error: it is there before any attempt, and must not take the focus from Nama. */}
      {full && (
        <p className="rounded-control bg-bg px-3 py-2 text-sm text-muted">
          {scopeShared
            ? `Tampilan bersama sudah ${MAX_VIEWS} (batas maksimal). Hapus salah satu dulu.`
            : `Tampilan saya sudah ${MAX_VIEWS} (batas maksimal). Hapus salah satu dulu, atau bagikan ke tim.`}
        </p>
      )}
      <FormError message={formError} />
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
          Batal
        </Button>
        <Button type="submit" loading={busy} disabled={full || (mode !== "rename" && tooBig)}>
          {mode === "share" ? "Bagikan" : "Simpan"}
        </Button>
      </div>
    </form>
  );
}
