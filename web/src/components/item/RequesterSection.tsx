"use client";

import { useEffect, useId, useState } from "react";
import { ApiError, apiFetch, newMutationId, RESYNC_MESSAGE } from "@/lib/api";
import { daysLeft } from "@/lib/board";
import { checkName, NO_EMAIL_NOTE, checkRequesterEmail, confirmationLabel, emailStatusText } from "@/lib/requester";
import { addRequester, MAX_REQUESTERS, MSG_INTAKE_SINGLE, MSG_MAX_REQUESTERS, optimisticRequesters, progressText, removeRequester, requestersOf, toInputs, waitingNames, type RequesterInput } from "@/lib/requesters";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";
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
  /** True while a requester is typed under "Tambah manual" but not added. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Inside a PanelSection: no own heading or top rule. */
  bare?: boolean;
  /**
   * A read-only task: requesters as text. "Kirim ulang" stays (the api
   * allows a resend on an archived task and in an archived project, F21b/F32b).
   */
  readOnly?: boolean;
}

/** Who asked for this task (up to 10), how their confirmation stands and whether the last email reached them. */
export function RequesterSection({ item, sync, save, error, clearError, disabled, onDirtyChange, bare = false, readOnly = false }: RequesterSectionProps) {
  const id = useId();
  const now = useNow(60_000);
  const r = item.requester;
  const list = requestersOf(item);
  // A name-only requester (no email) is not in the list: it is shown as a row and goes with the next save.
  const legacy = list.length === 0 && r ? r : null;
  const count = list.length;
  const conf = r?.confirmation ?? null;
  const pending = conf?.status === "pending";
  // Inside a PanelSection the section (and its header) is outside: no second region.
  const Wrap = bare ? "div" : "section";
  // What is typed in "Tambah manual" but not added yet.
  const [nameDraft, setNameDraft] = useState("");
  const [emailDraft, setEmailDraft] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [local, setLocal] = useState<{ name?: string; email?: string; list?: string }>({});
  const [resending, setResending] = useState(false);
  const [resendMsg, setResendMsg] = useState<string | null>(null);
  // Admins may keep a requester they typed here.
  const admin = useUser().role === "admin";
  const stakeholders = useStakeholders(!readOnly).data;
  const remember = useRememberStakeholder();
  const [keepIt, setKeepIt] = useState(false);
  const [savedToList, setSavedToList] = useState<string | null>(null);
  const [rememberError, setRememberError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // The task became read-only with an unsaved name or email (archived by someone else): drop it and say so.
  const [dropped, setDropped] = useState(false);
  if (readOnly && (nameDraft !== "" || emailDraft !== "")) {
    setNameDraft("");
    setEmailDraft("");
    setDropped(true);
  }
  const dirty = !readOnly && (nameDraft.trim() !== "" || emailDraft.trim() !== "");
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  // Leaving (another item, the panel closing after "Buang") must not leave the flag raised.
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const current = (): RequesterInput[] => toInputs(list);

  /** Saves the whole list. */
  const saveList = (next: RequesterInput[]) => {
    const { requester, requesters } = optimisticRequesters(item, next);
    return save("requester", { requesters: next }, { requester, requesters });
  };

  const addEntry = async (entry: RequesterInput): Promise<boolean> => {
    const out = addRequester(current(), entry);
    if (!out.ok) {
      setLocal((l) => ({ ...l, list: out.error }));
      return false;
    }
    setLocal((l) => ({ ...l, list: undefined }));
    clearError("requester");
    return saveList(out.list);
  };

  const pick = async (s: Stakeholder) => {
    setSavedToList(null);
    await addEntry({ name: s.name, email: s.email });
  };

  const remove = async (email: string) => {
    const out = removeRequester(current(), email, { awaiting: pending });
    if (!out.ok) return setLocal((l) => ({ ...l, list: out.error }));
    setLocal((l) => ({ ...l, list: undefined }));
    clearError("requester");
    await saveList(out.list);
  };

  const typedEmail = emailDraft.trim().toLowerCase();
  const offerRemember = admin && !readOnly && !!stakeholders && isNewEmail(stakeholders, typedEmail);

  const addManual = async () => {
    if (adding) return;
    const next: typeof local = {};
    const bad = checkName(nameDraft);
    if (bad) next.name = bad;
    const c = checkRequesterEmail(emailDraft, { required: true });
    if (!c.ok) next.email = c.error;
    setLocal(next);
    if (bad || !c.ok) return;
    setAdding(true);
    const name = nameDraft.trim();
    const wantKeep = keepIt && offerRemember;
    const ok = await addEntry({ name, email: c.value });
    setAdding(false);
    if (!ok) return; // what is wrong is under the field; what was typed stays
    setNameDraft("");
    setEmailDraft("");
    setKeepIt(false);
    setManualOpen(false);
    if (wantKeep) {
      setRememberError(null);
      const failed = await remember(name, c.value);
      if (failed) setRememberError(failed);
      else setSavedToList(c.value);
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

  const enter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void addManual();
    }
  };

  const last = r?.last_email ?? null;
  const emailText = emailStatusText(last?.status);
  const anyFailed = list.some((e) => e.last_email?.status === "failed") || (list.length === 0 && last?.status === "failed");
  // In a pending round, a requester who has not confirmed and has no email at
  // all was skipped by the api's daily limit when added: no link yet. The
  // existing resend sends it (or says the limit still holds).
  const noLink = pending && list.some((e) => !e.confirmed && !e.last_email);
  // An intake request keeps one requester until it is accepted.
  const single = !!item.intake_state && item.intake_state !== "accepted";
  const full = count >= MAX_REQUESTERS || (single && count >= 1);
  const showManual = manualOpen || (count === 0 && !legacy) || dirty;
  const listError = local.list ?? error;
  const progress = pending && conf ? progressText(conf.confirmed, conf.total) : null;
  const waiting = pending ? waitingNames(list) : [];

  const rowStatus = (e: (typeof list)[number]) => {
    const failedRow = e.last_email?.status === "failed";
    return (
      <span className="flex flex-wrap items-center gap-x-2 text-xs">
        {pending && <span className={e.confirmed ? "font-semibold text-success" : "text-muted"}>{e.confirmed ? "Sudah konfirmasi" : "Menunggu"}</span>}
        {failedRow && <span className="font-semibold text-danger">Email gagal terkirim</span>}
        {pending && !e.confirmed && !e.last_email && <span className="font-semibold text-danger">Belum ada tautan</span>}
      </span>
    );
  };

  return (
    <Wrap aria-labelledby={bare ? undefined : `${id}-title`} className={bare ? "flex flex-col gap-3" : "flex flex-col gap-3 border-t border-border pt-4"}>
      {!bare && (
        <h3 id={`${id}-title`} className="text-base font-bold text-text">
          Pemohon
        </h3>
      )}

      {(count > 0 || legacy) && (
        <ul aria-label="Daftar pemohon" className="flex flex-col divide-y divide-border rounded-control border border-border">
          {list.map((e) => (
            <li key={e.email} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-base font-semibold text-text">{e.name}</span>
                <span className="truncate text-sm text-muted">{e.email}</span>
                {rowStatus(e)}
              </span>
              {!readOnly && (
                <Button variant="ghost" aria-label={`Hapus ${e.name}`} onClick={() => void remove(e.email)} disabled={disabled}>
                  Hapus
                </Button>
              )}
            </li>
          ))}
          {legacy && (
            <li className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-base font-semibold text-text">{legacy.name}</span>
                <span className="text-xs text-muted">Tanpa email</span>
              </span>
              {!readOnly && (
                <Button variant="ghost" aria-label={`Hapus ${legacy.name}`} onClick={() => void saveList([])} disabled={disabled}>
                  Hapus
                </Button>
              )}
            </li>
          )}
        </ul>
      )}
      {count === 0 && !legacy && readOnly && <p className="text-base text-muted">Belum ada</p>}

      {!readOnly && (
        <div className="flex flex-col gap-3">
          {full ? (
            <p role="status" className="text-sm font-semibold text-muted">
              {single ? MSG_INTAKE_SINGLE : MSG_MAX_REQUESTERS}
            </p>
          ) : (
            <>
              <div className="empty:hidden">
                <StakeholderPicker disabled={disabled} selected={list.map((e) => e.email)} label="Pilih dari stakeholder" onPick={(s) => void pick(s)} />
              </div>
              {!showManual && (
                <div>
                  <Button variant="secondary" onClick={() => setManualOpen(true)} disabled={disabled}>
                    Tambah manual
                  </Button>
                </div>
              )}
              {showManual && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Input
                    label="Nama pemohon"
                    value={nameDraft}
                    disabled={disabled}
                    autoComplete="off"
                    error={local.name}
                    onChange={(e) => {
                      setNameDraft(e.target.value);
                      setSavedToList(null);
                    }}
                    onKeyDown={enter}
                  />
                  <Input
                    label="Email pemohon"
                    type="email"
                    inputMode="email"
                    autoComplete="off"
                    value={emailDraft}
                    disabled={disabled}
                    error={local.email}
                    onChange={(e) => {
                      setEmailDraft(e.target.value);
                      setSavedToList(null);
                      setRememberError(null);
                      setLocal((l) => ({ ...l, email: undefined, list: undefined }));
                      clearError("requester");
                    }}
                    onKeyDown={enter}
                  />
                  <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                    <Button onClick={() => void addManual()} loading={adding} disabled={disabled}>
                      Tambah pemohon
                    </Button>
                    {count > 0 && !dirty && (
                      <Button variant="ghost" onClick={() => setManualOpen(false)}>
                        Tutup
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {showManual && offerRemember && <RememberCheckbox checked={keepIt} onChange={setKeepIt} disabled={disabled} />}
            </>
          )}
        </div>
      )}

      {listError && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {listError}
        </p>
      )}
      {savedToList && (
        <p role="status" className="text-sm font-semibold text-success">
          Tersimpan di daftar stakeholder.
        </p>
      )}
      {rememberError && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {rememberError}
        </p>
      )}

      {readOnly && dropped && (
        <p role="status" data-draft-dropped className="text-xs font-semibold text-muted">
          {REQUESTER_DRAFT_DROPPED}
        </p>
      )}

      {r && !r.email && count === 0 && <p className="text-xs text-muted">{NO_EMAIL_NOTE}</p>}

      {(conf || last || anyFailed) && (
        <dl className="flex flex-col gap-1 text-sm">
          {conf && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-muted">Konfirmasi:</dt>
              <dd className="font-semibold text-text">
                {confirmationLabel(conf.status)}
                {pending && <span className="font-normal text-muted"> · sisa {daysLeft(conf.expires_at, now)} hari</span>}
              </dd>
              {progress && <dd className="w-full font-semibold text-text">{progress}</dd>}
              {waiting.length > 0 && count > 1 && <dd className="w-full text-xs text-muted">Menunggu: {waiting.join(", ")}</dd>}
              {conf.note && <dd className="w-full whitespace-pre-wrap break-words text-xs text-muted">Catatan: {conf.note}</dd>}
            </div>
          )}
          {last && emailText && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <dt className="text-muted">{EMAIL_KIND[last.kind] ? `Email ${EMAIL_KIND[last.kind]}:` : "Email:"}</dt>
              <dd className={anyFailed || last.status === "failed" ? "font-semibold text-danger" : "font-semibold text-text"}>{emailText}</dd>
              {anyFailed && (
                <dd>
                  <Button variant="secondary" onClick={() => void resend()} loading={resending} disabled={disabled}>
                    Kirim ulang
                  </Button>
                </dd>
              )}
            </div>
          )}
          {noLink && !anyFailed && (
            <div className="flex flex-wrap items-center gap-x-2">
              <dt className="text-muted">Email:</dt>
              <dd className="font-semibold text-danger">belum terkirim ke sebagian pemohon (batas harian)</dd>
              <dd>
                <Button variant="secondary" onClick={() => void resend()} loading={resending} disabled={disabled}>
                  Kirim ulang
                </Button>
              </dd>
            </div>
          )}
          {!last && anyFailed && (
            <div className="flex flex-wrap items-center gap-x-2">
              <dt className="text-muted">Email:</dt>
              <dd className="font-semibold text-danger">gagal</dd>
              <dd>
                <Button variant="secondary" onClick={() => void resend()} loading={resending} disabled={disabled}>
                  Kirim ulang
                </Button>
              </dd>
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
