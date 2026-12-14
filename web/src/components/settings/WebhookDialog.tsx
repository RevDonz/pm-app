"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent } from "react";
import { isLostAnswer } from "@/lib/api";
import { useUser } from "@/lib/user-context";
import {
  changeOf,
  createWebhook,
  EVENT_GROUPS,
  eventTypesText,
  fetchWebhooks,
  mergeDraft,
  patchWebhook,
  toDraft,
  validateWebhookDraft,
  webhookErrorText,
  webhooksKey,
  type DraftField,
  type WebhookDraft,
  type WebhookDTO,
  type WebhookErrors,
} from "@/lib/webhooks";
import { useSheetProps } from "@/components/cycles/CycleDialog";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { Input } from "@/components/ui/Input";
import { cn } from "@/components/ui/cn";
import { WebhookSecret } from "./WebhookSecret";

const FIELD_NAME: Record<DraftField, string> = { url: "URL", description: "Keterangan", eventTypes: "Event" };
/** Their order on screen: the first one with an error takes the focus. */
const FIELDS = ["url", "description", "events"] as const;

export interface WebhookDialogProps {
  projectId: string;
  /** The webhook to edit as the list has it now (it changes while the form is open); null when it is gone. Absent: add one. */
  webhook?: WebhookDTO | null;
  /** `urlChanged`: an existing webhook now sends somewhere else. */
  onClose: (result: "cancelled" | "created" | "saved", urlChanged?: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Tambah / Ubah webhook (spec §5.9.8). Saving sends only the fields changed here, and looks at the webhook once
 * more first: what another admin changed meanwhile is never overwritten without saying so (mergeDraft).
 * A new webhook's secret follows in the same place, once (WebhookSecret).
 */
export function WebhookDialog({ projectId, webhook, onClose, onCloseAutoFocus }: WebhookDialogProps) {
  const me = useUser();
  const qc = useQueryClient();
  const sheet = useSheetProps();
  const uid = useId();
  const editing = webhook !== undefined;
  const form = useRef<HTMLFormElement>(null);
  const [base, setBase] = useState<WebhookDraft>(() => toDraft(webhook ?? null));
  const [draft, setDraft] = useState(base);
  const [taken, setTaken] = useState<DraftField[]>([]);
  const [conflicts, setConflicts] = useState<DraftField[]>([]);
  const [errors, setErrors] = useState<WebhookErrors>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [secret, setSecret] = useState<string | null>(null);
  const revealed = useRef(false);
  // A new URL was sent and no answer came: it may be saved, and then the old receiver still holds the secret.
  const unanswered = useRef<string | null>(null);
  const urlSaved = () => unanswered.current !== null && base.url === unanswered.current;
  const cancel = () => (urlSaved() ? onClose("saved", true) : onClose("cancelled"));

  // Someone else's change arrives with the list. (Adjusted while rendering, React's "previous value" pattern.)
  if (webhook && !busy && secret === null) {
    const theirs = toDraft(webhook);
    if (Object.keys(changeOf(base, theirs)).length > 0) {
      const m = mergeDraft(base, draft, theirs);
      setBase(theirs);
      setDraft(m.draft);
      setTaken((cur) => [...new Set([...cur, ...m.taken])]);
      setConflicts((cur) => [...new Set([...cur, ...m.conflicts])]);
    }
  }

  const gone = editing && webhook === null;
  const change = changeOf(base, draft);
  const takesOver = !!webhook && change.url !== undefined && webhook.owner.id !== me.id;

  function set(patch: Partial<WebhookDraft>, error: keyof WebhookErrors) {
    setDraft((d) => ({ ...d, ...patch }));
    setErrors((e) => (e[error] || e.form ? { ...e, [error]: undefined, form: undefined } : e));
  }
  function show(next: WebhookErrors) {
    setErrors(next);
    const first = FIELDS.find((f) => next[f]);
    if (first) requestAnimationFrame(() => form.current?.querySelector<HTMLElement>(`input[data-field="${first}"], [data-field="${first}"] input:checked`)?.focus());
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    const local = validateWebhookDraft(draft);
    if (Object.keys(local).length > 0) return show(local);
    if (editing && Object.keys(change).length === 0) return cancel();
    sending.current = true;
    setBusy(true);
    setErrors({});
    try {
      if (!editing) {
        const out = await createWebhook(projectId, draft);
        revealed.current = true;
        setSecret(out.secret);
        void qc.invalidateQueries({ queryKey: webhooksKey(projectId) });
        return;
      }
      // Once more before writing: the list may be 15 s old.
      const now = (await qc.fetchQuery({ queryKey: webhooksKey(projectId), queryFn: () => fetchWebhooks(projectId), staleTime: 0 })).find((w) => w.id === webhook?.id);
      if (!now) return;
      // The merge above runs on the new list and names the field; saving again is then a decision.
      if (mergeDraft(base, draft, toDraft(now)).conflicts.length > 0) return;
      const out = await patchWebhook(now.id, change).catch((err) => {
        if (change.url !== undefined && isLostAnswer(err)) unanswered.current = change.url;
        throw err;
      });
      qc.setQueryData<WebhookDTO[]>(webhooksKey(projectId), (cur) => cur?.map((w) => (w.id === out.webhook.id ? out.webhook : w)));
      void qc.invalidateQueries({ queryKey: webhooksKey(projectId) });
      onClose("saved", change.url !== undefined || urlSaved());
    } catch (err) {
      const next = webhookErrorText(err);
      show(next);
      if (next.form || isLostAnswer(err)) void qc.invalidateQueries({ queryKey: webhooksKey(projectId) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (secret !== null) {
    return <WebhookSecret secret={secret} title="Webhook ditambahkan" onDone={() => onClose("created")} onCloseAutoFocus={onCloseAutoFocus} />;
  }

  const conflictText = (f: DraftField) =>
    conflicts.includes(f) ? (
      <p id={`${uid}-${f}-conflict`} role="alert" className="rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg wrap-anywhere">
        Admin lain baru saja mengubahnya menjadi “{f === "eventTypes" ? eventTypesText(base.eventTypes) : base[f] || "(kosong)"}”. Simpan akan menggantinya dengan isian Anda.
      </p>
    ) : null;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && cancel()}
      // The form gives way to the secret: focus belongs to the new dialog then.
      onCloseAutoFocus={(e) => (revealed.current ? e.preventDefault() : onCloseAutoFocus(e))}
      title={editing ? "Ubah webhook" : "Tambah webhook"}
      {...sheet}
      className={sheet.variant === "sheet" ? sheet.className : "md:max-h-[calc(100dvh-4rem)] md:max-w-xl md:overflow-y-auto"}
    >
      <form ref={form} onSubmit={submit} noValidate className="mt-4 flex flex-col gap-4 max-md:mt-0 max-md:flex-1">
        {gone && (
          <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
            Webhook ini sudah dihapus admin lain.
          </p>
        )}
        {taken.length > 0 && (
          <p role="status" className="rounded-control bg-warning-bg px-3 py-2 text-sm text-warning-fg">
            Admin lain baru saja mengubah {taken.map((f) => FIELD_NAME[f]).join(" dan ")} webhook ini. Formulir ini sudah memakai yang terbaru.
          </p>
        )}
        <div className="flex flex-col gap-2">
          <Input
            label="URL"
            data-field="url"
            type="url"
            inputMode="url"
            placeholder="https://…"
            value={draft.url}
            onChange={(e) => set({ url: e.target.value }, "url")}
            error={errors.url}
            hint="Admin lain di proyek ini bisa melihat URL ini, termasuk token di dalamnya."
            maxLength={2048}
            autoComplete="off"
            spellCheck={false}
          />
          {conflictText("url")}
          {takesOver && (
            <p role="status" className="text-sm font-semibold">
              Anda akan menjadi pemilik webhook ini.
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2">
          <Input
            label="Keterangan (opsional)"
            data-field="description"
            placeholder="mis. Bot chat tim"
            value={draft.description}
            onChange={(e) => set({ description: e.target.value }, "description")}
            error={errors.description}
            maxLength={400}
            autoComplete="off"
          />
          {conflictText("description")}
        </div>
        <div className="flex flex-col gap-2">
          <EventPicker value={draft.eventTypes} onChange={(eventTypes) => set({ eventTypes }, "events")} error={errors.events} />
          {conflictText("eventTypes")}
        </div>
        <p className="text-sm text-muted">
          Judul task, komentar internal, nama berkas, tujuan siklus, dan deskripsi modul dikirim apa adanya, jadi bisa memuat nama pemohon.
        </p>
        <FormError message={errors.form ?? null} />
        <div className="flex justify-end gap-2 max-md:mt-auto max-md:*:flex-1">
          <Button variant="secondary" onClick={cancel} disabled={busy}>
            Batal
          </Button>
          <Button type="submit" loading={busy} disabled={gone}>
            Simpan
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

const CHECK = "size-4 shrink-0 accent-[var(--color-accent-text)]";
const ROW = "flex min-h-11 cursor-pointer items-center gap-2 md:min-h-8";

/** Semua event, or a checklist per group; a group's own box ticks all of it. */
function EventPicker({ value, onChange, error }: { value: string[] | null; onChange: (types: string[] | null) => void; error?: string }) {
  const id = useId();
  const picked = value ?? [];
  const toggle = (types: string[], on: boolean) => onChange(on ? [...new Set([...picked, ...types])] : picked.filter((t) => !types.includes(t)));
  return (
    <fieldset data-field="events" aria-describedby={error ? id : undefined} className="min-w-0">
      <legend className="mb-1 text-sm font-semibold">Event</legend>
      <label className={cn(ROW, value === null && "font-semibold")}>
        <input type="radio" name={`${id}-mode`} checked={value === null} onChange={() => onChange(null)} className={CHECK} />
        Semua event
      </label>
      <label className={cn(ROW, value !== null && "font-semibold")}>
        <input type="radio" name={`${id}-mode`} checked={value !== null} onChange={() => onChange([])} className={CHECK} />
        Pilih event…
      </label>
      {error && (
        <p id={id} role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
      {value !== null && (
        <div className="mt-1 divide-y divide-border rounded-control border border-border px-3">
          {EVENT_GROUPS.map((g) => {
            const types = g.types.map((t) => t.type);
            const on = types.filter((t) => picked.includes(t)).length;
            return (
              <div key={g.label} role="group" aria-label={g.label} className="py-1.5">
                <label className={cn(ROW, "font-semibold")}>
                  <input
                    type="checkbox"
                    checked={on === types.length}
                    ref={(el) => {
                      if (el) el.indeterminate = on > 0 && on < types.length;
                    }}
                    onChange={(e) => toggle(types, e.target.checked)}
                    className={CHECK}
                  />
                  {g.label}
                </label>
                <div className="ml-6 flex flex-wrap gap-x-5">
                  {g.types.map((t) => (
                    <label key={t.type} className={ROW} title={t.type}>
                      <input type="checkbox" checked={picked.includes(t.type)} onChange={(e) => toggle([t.type], e.target.checked)} className={CHECK} />
                      {t.label}
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}
