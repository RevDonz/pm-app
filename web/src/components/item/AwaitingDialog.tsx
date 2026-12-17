"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import type { MoveExtras } from "@/components/board/useMoveItem";
import { checkName, NO_EMAIL_NOTE, checkNote, checkRequesterEmail, noteLength, NOTE_MAX } from "@/lib/requester";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import { optimisticRequesters, requestersOf, sentToText } from "@/lib/requesters";
import { isNewEmail, useRememberStakeholder, useStakeholders } from "@/lib/stakeholders";
import { showSnackbar } from "@/lib/snackbar";
import type { Item } from "@/lib/types";
import { useUser } from "@/lib/user-context";
import { RememberCheckbox } from "@/components/stakeholders/RememberCheckbox";
import { StakeholderPicker } from "@/components/stakeholders/StakeholderPicker";
import { useItemPatch } from "./useItemPatch";

export interface AwaitingDialogProps {
  item: Item;
  sync: ProjectSync;
  onResolve: (extras: MoveExtras | null) => void;
  /** The move is on the way (the dialog stays up until it settles). */
  busy?: boolean;
  /** Why the move failed; the typed note stays so Kirim can try again. */
  error?: string | null;
  /** Opens CloseWithoutConfirmationDialog over this one. */
  onCloseWithout: () => void;
}

/**
 * "Kirim konfirmasi ke pemohon": previews the email the requester gets, takes an
 * optional note and, when the item has no requester email yet, asks for one
 * (saved on the item before the move is sent).
 */
export function AwaitingDialog({ item, sync, onResolve, onCloseWithout, busy: moving = false, error: moveError = null }: AwaitingDialogProps) {
  const id = useId();
  const patch = useItemPatch(sync, item.id);
  const known = item.requester?.email ?? "";
  const [name, setName] = useState(item.requester?.name ?? "");
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<{ name?: string; email?: string; note?: string }>({});
  const [saving, setSaving] = useState(false);
  const busy = saving || moving;
  // The requester typed here is saved once; a second Kirim after a failed move only resends the move.
  const savedFor = useRef("");
  const admin = useUser().role === "admin";
  const stakeholders = useStakeholders(!known).data;
  const rememberStakeholder = useRememberStakeholder();
  const [remember, setRemember] = useState(false);
  const offerRemember = admin && !known && !!stakeholders && isNewEmail(stakeholders, email);

  const recipients = requestersOf(item).map((e) => e.email);
  const several = sentToText(recipients.length);
  const recipient = known || email.trim().toLowerCase();
  const noteText = note.trim();

  const submit = async () => {
    if (busy) return;
    const next: typeof errors = {};
    const noteErr = checkNote(note);
    if (noteErr) next.note = noteErr;
    let cleanEmail = "";
    if (!known) {
      const e = checkRequesterEmail(email, { required: true });
      if (!e.ok) next.email = e.error;
      else cleanEmail = e.value;
      const n = checkName(name);
      if (n) next.name = n;
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    if (!known && savedFor.current !== `${name.trim()}\n${cleanEmail}`) {
      setSaving(true);
      const cleanName = name.trim();
      const only = { name: cleanName || cleanEmail.split("@")[0], email: cleanEmail };
      const saved = await patch.save("requester", { requesters: [{ name: cleanName, email: cleanEmail }] }, optimisticRequesters(item, [only]));
      setSaving(false);
      if (!saved) return; // the server's message is in patch.errors.requester
      savedFor.current = `${cleanName}\n${cleanEmail}`;
      if (remember && offerRemember) {
        // The move goes on either way; the dialog closes, so a failure is said in the snackbar.
        void rememberStakeholder(cleanName, cleanEmail).then((failed) => failed && showSnackbar({ text: failed }));
      }
    }
    onResolve(noteText ? { completion_note: noteText } : {});
  };

  const serverError = patch.errors.requester;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && onResolve(null)}
      title="Kirim konfirmasi ke pemohon"
      onEscapeKeyDown={(e) => {
        // Esc belongs to the open stakeholder list.
        if ((e.target as HTMLElement | null)?.closest?.("[data-esc-scope]")) e.preventDefault();
      }}
      description={`Pemohon diminta memeriksa dan mengonfirmasi ${item.key}. Tanpa respons dalam 7 hari, task ditutup otomatis.`}
      className="max-h-[calc(100dvh-32px)] overflow-y-auto"
    >
      <form
        noValidate
        className="mt-4 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {!known && (
          <div className="flex flex-col gap-3">
            <StakeholderPicker
              disabled={busy}
              onPick={(s) => {
                setName(s.name);
                setEmail(s.email);
                setErrors((cur) => ({ ...cur, name: undefined, email: undefined }));
                patch.clearError("requester");
              }}
            />
            <Input label="Nama pemohon" value={name} autoComplete="off" error={errors.name} onChange={(e) => setName(e.target.value)} />
            <Input
              label="Email pemohon"
              type="email"
              inputMode="email"
              autoComplete="off"
              value={email}
              error={errors.email ?? serverError}
              onChange={(e) => {
                setEmail(e.target.value);
                setErrors((cur) => ({ ...cur, email: undefined }));
                patch.clearError("requester");
              }}
            />
            {offerRemember && <RememberCheckbox checked={remember} onChange={setRemember} disabled={busy} />}
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-note`} className="text-sm font-semibold text-text">
            Catatan untuk pemohon
          </label>
          <textarea
            id={`${id}-note`}
            value={note}
            rows={3}
            aria-invalid={errors.note ? true : undefined}
            aria-describedby={`${id}-note-meta`}
            onChange={(e) => {
              setNote(e.target.value);
              setErrors((cur) => ({ ...cur, note: undefined }));
            }}
            className="min-h-20 w-full rounded-control border border-border-strong bg-surface px-3 py-2 text-base text-text"
          />
          <div id={`${id}-note-meta`} className="flex justify-between gap-2 text-xs">
            {errors.note ? (
              <p role="alert" className="font-semibold text-danger">
                {errors.note}
              </p>
            ) : (
              <span className="text-muted">Opsional. Muncul di email dan halaman konfirmasi.</span>
            )}
            <span className={noteLength(note) > NOTE_MAX ? "font-semibold text-danger" : "text-muted"}>
              {noteLength(note)}/{NOTE_MAX}
            </span>
          </div>
        </div>

        {!recipient ? (
          <p className="rounded-control border border-border bg-bg p-3 text-sm text-muted">{NO_EMAIL_NOTE}</p>
        ) : (
        <section aria-label="Pratinjau email" className="flex flex-col gap-1 rounded-control border border-border bg-bg p-3 text-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">Pratinjau email</p>
          <p>
            <span className="text-muted">Kepada: </span>
            <span className="break-all">{recipients.length > 1 ? recipients.join(", ") : recipient}</span>
          </p>
          <p>
            <span className="text-muted">Subjek: </span>
            <span className="break-words font-semibold">{`[${item.key}] Mohon konfirmasi: ${item.title}`}</span>
          </p>
          {several && <p className="font-semibold text-text">{several}. Semua harus mengonfirmasi.</p>}
          <p className="text-muted">Isi email: tombol untuk membuka halaman konfirmasi, batas 7 hari.</p>
          {noteText && (
            <p className="whitespace-pre-wrap break-words border-l-4 border-border pl-3">
              <span className="block text-xs text-muted">Catatan dari developer:</span>
              {noteText}
            </p>
          )}
        </section>
        )}

        {moveError && (
          <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
            {moveError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" onClick={onCloseWithout} disabled={busy}>
            Tutup tanpa konfirmasi…
          </Button>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => onResolve(null)} disabled={busy}>
              Batal
            </Button>
            <Button type="submit" loading={busy}>
              Kirim
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
