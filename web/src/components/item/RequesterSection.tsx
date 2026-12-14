"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE } from "@/lib/api";
import { daysLeft } from "@/lib/board";
import { checkName, NO_EMAIL_NOTE, checkRequesterEmail, confirmationLabel, emailStatusText } from "@/lib/requester";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Requester } from "@/lib/types";
import { isNewEmail, useRememberStakeholder, useStakeholders, type Stakeholder } from "@/lib/stakeholders";
import { useNow } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";
import { RememberCheckbox } from "@/components/stakeholders/RememberCheckbox";
import { StakeholderPicker } from "@/components/stakeholders/StakeholderPicker";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PATCH_TIMEOUT_MS, type FieldName } from "./useItemPatch";

const EMAIL_KIND: Record<string, string> = {
  awaiting_confirmation: "konfirmasi",
  developer_reply: "balasan",
  cancelled: "pembatalan",
};

/** An unsaved requester name or email when the task became read-only. */
export const REQUESTER_DRAFT_DROPPED = "Perubahan data pemohon yang belum disimpan dibuang karena task ini sekarang hanya bisa dibaca.";

export interface RequesterSectionProps {
  item: Item;
  sync: ProjectSync;
  save: (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;
  error?: string;
  clearError: (field: FieldName) => void;
  disabled: boolean;
  /** True while the name or email draft differs from the saved value. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Inside a PanelSection: no own heading or top rule. */
  bare?: boolean;
  /**
   * A read-only task: name and email as text. "Kirim ulang" stays (the api
   * allows a resend on an archived task and in an archived project, F21b/F32b).
   */
  readOnly?: boolean;
}

/** Who asked for this task, how their confirmation stands and whether the last email reached them. */
export function RequesterSection({ item, sync, save, error, clearError, disabled, onDirtyChange, bare = false, readOnly = false }: RequesterSectionProps) {
  const id = useId();
  const now = useNow(60_000);
  const r = item.requester;
  // Inside a PanelSection the section (and its header) is outside: no second region.
  const Wrap = bare ? "div" : "section";
  // What is typed but not saved yet (null = show the saved value).
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [emailDraft, setEmailDraft] = useState<string | null>(null);
  const [local, setLocal] = useState<{ name?: string; email?: string }>({});
  const [resending, setResending] = useState(false);
  const [resendMsg, setResendMsg] = useState<string | null>(null);
  // Admins may keep a requester they typed here: the checkbox appears once they have typed one.
  const admin = useUser().role === "admin";
  const stakeholders = useStakeholders(!readOnly).data;
  const remember = useRememberStakeholder();
  const [typed, setTyped] = useState(false);
  /** The email this checkbox saved (or is saving). */
  const [remembered, setRemembered] = useState<string | null>(null);
  const [rememberError, setRememberError] = useState<string | null>(null);

  // The task became read-only with an unsaved name or email (archived by someone else): drop it and say so.
  const [dropped, setDropped] = useState(false);
  if (readOnly && (nameDraft !== null || emailDraft !== null)) {
    setNameDraft(null);
    setEmailDraft(null);
    setDropped(true);
  }
  const dirty =
    !readOnly &&
    ((nameDraft !== null && nameDraft.trim() !== (r?.name ?? "")) || (emailDraft !== null && emailDraft.trim().toLowerCase() !== (r?.email ?? "")));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  // Leaving (another item, the panel closing after "Buang") must not leave the flag raised.
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // A pick from the list supersedes a commit still on its way: that one's failure must not bring its draft back.
  const picks = useRef(0);

  const commitEmail = async () => {
    if (emailDraft === null) return;
    const draft = emailDraft;
    const pickedBefore = picks.current;
    const c = checkRequesterEmail(draft, { required: false });
    if (!c.ok) return setLocal((l) => ({ ...l, email: c.error }));
    setEmailDraft(null);
    setLocal((l) => ({ ...l, email: undefined }));
    if (c.value === (r?.email ?? "")) return clearError("requester");
    // A cleared email keeps the name (the server stores a name-only requester).
    const optimistic: Requester | null = c.value
      ? { name: r?.name || c.value.split("@")[0], email: c.value, confirmation: r?.confirmation ?? null, last_email: r?.last_email ?? null }
      : r?.name
        ? { name: r.name, email: "", confirmation: null, last_email: null }
        : null;
    const ok = await save("requester", { requester_email: c.value === "" ? null : c.value }, { requester: optimistic });
    if (!ok && picks.current === pickedBefore) setEmailDraft(draft); // keep what was typed, the message says what is wrong
  };

  const commitName = async () => {
    if (nameDraft === null) return;
    const draft = nameDraft;
    const pickedBefore = picks.current;
    const bad = checkName(draft);
    if (bad) return setLocal((l) => ({ ...l, name: bad }));
    setNameDraft(null);
    setLocal((l) => ({ ...l, name: undefined }));
    const clean = draft.trim();
    if (clean === (r?.name ?? "")) return;
    const name = clean || (r?.email ?? "").split("@")[0];
    const ok = await save("requester", { requester_name: clean }, { requester: name ? { name, email: r?.email ?? "", confirmation: r?.confirmation ?? null, last_email: r?.last_email ?? null } : null });
    if (!ok && picks.current === pickedBefore) setNameDraft(draft);
  };

  const pick = async (s: Stakeholder) => {
    picks.current += 1;
    setNameDraft(null);
    setEmailDraft(null);
    setLocal({});
    setTyped(false);
    clearError("requester");
    if (s.name === r?.name && s.email === r?.email) return;
    const requester: Requester = { name: s.name, email: s.email, confirmation: r?.confirmation ?? null, last_email: r?.last_email ?? null };
    await save("requester", { requester_name: s.name, requester_email: s.email }, { requester });
  };

  const candidate = (emailDraft ?? r?.email ?? "").trim().toLowerCase();
  const justSaved = remembered !== null && remembered === candidate;
  const offerRemember = admin && typed && !readOnly && !!stakeholders && (justSaved || isNewEmail(stakeholders, candidate));
  // The checkbox turns into a sentence once saved: there is nothing to untick.
  const savedText = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (justSaved) savedText.current?.focus();
  }, [justSaved]);
  const keep = async (on: boolean) => {
    if (!on) return;
    setRemembered(candidate);
    setRememberError(null);
    const failed = await remember(nameDraft ?? r?.name ?? "", candidate);
    if (failed) {
      setRemembered(null);
      setRememberError(failed);
    }
  };

  const resend = async () => {
    if (resending) return;
    if (sync.getState().resyncing) return setResendMsg(RESYNC_MESSAGE);
    setResending(true);
    setResendMsg(null);
    const cmid = newMutationId();
    try {
      const dto = await apiFetch<Item>(`/api/items/${encodeURIComponent(item.id)}/requester/resend`, { method: "POST", mutationId: cmid, timeoutMs: PATCH_TIMEOUT_MS });
      sync.confirm(cmid, { item: dto });
    } catch (err) {
      setResendMsg(err instanceof ApiError && err.code !== "timeout" ? err.message : "Gagal mengirim ulang email");
    } finally {
      setResending(false);
    }
  };

  const enter = (e: React.KeyboardEvent<HTMLInputElement>, commit: () => void) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    }
  };

  const conf = r?.confirmation ?? null;
  const last = r?.last_email ?? null;
  const emailText = emailStatusText(last?.status);
  const failed = last?.status === "failed";
  const emailError = local.email ?? error;

  return (
    <Wrap aria-labelledby={bare ? undefined : `${id}-title`} className={bare ? "flex flex-col gap-3" : "flex flex-col gap-3 border-t border-border pt-4"}>
      {!bare && (
        <h3 id={`${id}-title`} className="text-base font-bold text-text">
          Pemohon
        </h3>
      )}
      {readOnly ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
          {(
            [
              ["Nama pemohon", r?.name],
              ["Email pemohon", r?.email],
            ] as const
          ).map(([k, v]) => (
            <div key={k} className="flex min-w-0 flex-col gap-1">
              <dt className="text-sm font-semibold text-text">{k}</dt>
              <dd className="break-words text-base text-text">{v || <span className="text-muted">Belum ada</span>}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="empty:hidden sm:col-span-2">
            <StakeholderPicker disabled={disabled} onPick={(s) => void pick(s)} />
          </div>
          <Input
            label="Nama pemohon"
            value={nameDraft ?? r?.name ?? ""}
            disabled={disabled}
            autoComplete="off"
            error={local.name}
            onChange={(e) => {
              setNameDraft(e.target.value);
              setTyped(true);
            }}
            onBlur={() => void commitName()}
            onKeyDown={(e) => enter(e, () => void commitName())}
          />
          <Input
            label="Email pemohon"
            type="email"
            inputMode="email"
            autoComplete="off"
            value={emailDraft ?? r?.email ?? ""}
            disabled={disabled}
            error={emailError}
            onChange={(e) => {
              setEmailDraft(e.target.value);
              setTyped(true);
              setRememberError(null);
              setLocal((l) => ({ ...l, email: undefined }));
              clearError("requester");
            }}
            onBlur={() => void commitEmail()}
            onKeyDown={(e) => enter(e, () => void commitEmail())}
          />
        </div>
      )}

      {offerRemember && (
        <div className="flex flex-col gap-1">
          {justSaved ? (
            <p ref={savedText} tabIndex={-1} role="status" className="text-sm font-semibold text-success">
              Tersimpan di daftar stakeholder.
            </p>
          ) : (
            <RememberCheckbox checked={false} onChange={(on) => void keep(on)} disabled={disabled} />
          )}
          {rememberError && (
            <p role="alert" className="text-xs font-semibold text-danger">
              {rememberError}
            </p>
          )}
        </div>
      )}

      {readOnly && dropped && (
        <p role="status" data-draft-dropped className="text-xs font-semibold text-muted">
          {REQUESTER_DRAFT_DROPPED}
        </p>
      )}

      {r && !r.email && <p className="text-xs text-muted">{NO_EMAIL_NOTE}</p>}

      {(conf || last) && (
        <dl className="flex flex-col gap-1 text-sm">
          {conf && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted">Konfirmasi:</dt>
              <dd className="font-semibold text-text">
                {confirmationLabel(conf.status)}
                {conf.status === "pending" && <span className="font-normal text-muted"> · sisa {daysLeft(conf.expires_at, now)} hari</span>}
              </dd>
              {conf.note && <dd className="w-full whitespace-pre-wrap break-words text-xs text-muted">Catatan: {conf.note}</dd>}
            </div>
          )}
          {last && emailText && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <dt className="text-muted">{EMAIL_KIND[last.kind] ? `Email ${EMAIL_KIND[last.kind]}:` : "Email:"}</dt>
              <dd className={failed ? "font-semibold text-danger" : "font-semibold text-text"}>{emailText}</dd>
              {failed && (
                <dd>
                  <Button variant="secondary" onClick={() => void resend()} loading={resending} disabled={disabled}>
                    Kirim ulang
                  </Button>
                </dd>
              )}
            </div>
          )}
        </dl>
      )}
      {resendMsg && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {resendMsg}
        </p>
      )}
    </Wrap>
  );
}
