"use client";

import { ApiError } from "@/lib/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import {
  deriveView,
  errorText,
  fetchView,
  isInvalidLink,
  formatDeadline,
  MSG_KEPT_CLOSED,
  MSG_KEPT_REPLY,
  MSG_NETWORK,
  MSG_YOU_CONFIRMED,
  progressLine,
  MSG_REJECT_REQUIRED,
  MSG_REPLY_REQUIRED,
  sendConfirm,
  sendReject,
  sendReply,
  type LastAction,
  type PublicView,
} from "@/lib/requesterPage";
import { CommentForm } from "./CommentForm";
import { ConfirmStep } from "./ConfirmStep";
import { useSetAppName } from "./RequesterShell";
import { ClosedNote, InvalidLink, ResultBanner, StatusPill, Thread } from "./States";

type Load = { kind: "loading" } | { kind: "invalid" } | { kind: "failed" } | { kind: "ready"; view: PublicView };
type Step = "choose" | "confirm" | "reject";

/** The whole public page. A GET only reads; every change needs a button press, and buttons lock while a request is in flight. */
export function RequesterView({ token }: { token: string }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [last, setLast] = useState<LastAction>(null);
  const [step, setStep] = useState<Step>("choose");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const lock = useRef(false);
  const result = useRef<HTMLDivElement>(null);
  const chooseBtn = useRef<HTMLButtonElement>(null);
  const [focusResult, setFocusResult] = useState(0);
  const [replyOpen, setReplyOpen] = useState(false);

  const read = useCallback(
    (signal?: AbortSignal) => {
      fetchView(token, signal)
        .then((view) => setLoad({ kind: "ready", view }))
        .catch((err) => {
          if ((err as { name?: string })?.name === "AbortError") return;
          setLoad(isInvalidLink(err) ? { kind: "invalid" } : { kind: "failed" });
        });
    },
    [token],
  );
  useEffect(() => {
    const ctl = new AbortController();
    read(ctl.signal);
    return () => ctl.abort();
  }, [read]);

  const view = load.kind === "ready" ? load.view : null;
  const setAppName = useSetAppName();
  useEffect(() => {
    if (view) setAppName(view.app_name);
  }, [view, setAppName]);
  const title = view ? `${view.key} · ${view.title}` : null;
  useEffect(() => {
    if (!title) return;
    // Next re-applies the metadata title on its own schedule (WebKit does it after us), so hold ours.
    const apply = () => {
      if (document.title !== title) document.title = title;
    };
    apply();
    const obs = new MutationObserver(apply);
    obs.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, [title]);
  useEffect(() => {
    if (focusResult > 0) result.current?.focus();
  }, [focusResult]);

  /** Runs one POST at a time. A second press while one is in flight is ignored, even before React re-renders. */
  const act = async (action: LastAction, send: () => Promise<PublicView>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await send();
      setLast(action);
      setLoad({ kind: "ready", view: next });
      setStep("choose");
      setSent((n) => n + 1);
      setFocusResult((n) => n + 1);
    } catch (err) {
      if (isInvalidLink(err)) setLoad({ kind: "invalid" });
      else {
        setError(errorText(err));
        // 409: the request closed under us. Re-read so stale buttons go away.
        if (err instanceof ApiError && err.status === 409) read();
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  if (load.kind === "loading") return <p role="status" className="py-10 text-center text-lg text-muted">Memuat…</p>;
  if (load.kind === "invalid") return <InvalidLink />;
  if (load.kind === "failed")
    return (
      <section className="flex flex-col items-center gap-3 rounded-card border border-border bg-surface p-6 text-center shadow-card">
        <p role="alert" className="text-lg">{MSG_NETWORK}</p>
        <Button size="lg" onClick={() => {
            setLoad({ kind: "loading" });
            read();
          }}>
          Coba lagi
        </Button>
      </section>
    );

  const r = load.view;
  const vm = deriveView(r, last);
  const confirmationId = r.confirmation?.id ?? "";
  const progress = progressLine(r.confirmation);
  const deadline = r.confirmation?.status === "pending" ? formatDeadline(r.confirmation.expires_at) : "";
  // After a stored reject the reply box waits behind "Tambah pesan"; a kept text opens it.
  const replyCollapsed = vm.banner === "rejected" && !replyOpen;
  const closed = !r.can_reply && vm.banner !== "thanks";
  const cancelStep = () => {
    setStep("choose");
    setError(null);
    requestAnimationFrame(() => chooseBtn.current?.focus());
  };
  const errorBox = (msg: string) => (
    <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-base font-semibold text-danger">
      {msg}
    </p>
  );

  return (
    <div className="flex flex-col gap-5 text-lg">
      <header className="flex flex-col gap-2">
        <p className="text-base font-semibold text-muted">{r.key}</p>
        <h1 className="text-2xl font-bold leading-8">{r.title}</h1>
        <div>
          <StatusPill category={r.status_category} label={vm.waitingOthers ? "Menunggu pemohon lain" : undefined} />
        </div>
      </header>

      <ResultBanner ref={result} banner={vm.banner} status={r} />

      {r.note && (
        <section aria-labelledby="note-h" className="rounded-card border border-border bg-surface px-4 py-3">
          <h2 id="note-h" className="text-base font-semibold text-muted">
            Catatan dari tim developer
          </h2>
          <p className="mt-1 whitespace-pre-wrap break-words text-lg">{r.note}</p>
        </section>
      )}

      {closed && <ClosedNote category={r.status_category} />}
      {error && !vm.showConfirmation && !vm.showReply && errorBox(error)}

      {vm.showConfirmation && (
        <section aria-labelledby="ask-h" className="flex flex-col gap-3">
          <h2 id="ask-h" className="text-xl font-bold">
            Apakah hasilnya sudah sesuai?
          </h2>
          <p>Tim developer sudah selesai mengerjakan permintaan ini. Mohon periksa, lalu beri tahu kami hasilnya.</p>
          {progress && <p className="font-semibold">{progress}</p>}
          {deadline && <p className="text-base text-muted">Bila tidak dijawab sampai {deadline}, permintaan ini otomatis ditandai selesai.</p>}
          {step === "choose" && (
            <>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button ref={chooseBtn} size="lg" disabled={busy} onClick={() => setStep("confirm")} className="text-lg sm:flex-1">
                  Sudah sesuai
                </Button>
                <Button size="lg" variant="secondary" disabled={busy} onClick={() => setStep("reject")} className="text-lg sm:flex-1">
                  Belum sesuai
                </Button>
              </div>
              <p className="text-base text-muted">Sudah sesuai = permintaan ditandai selesai. Belum sesuai = tim mengerjakannya lagi.</p>
            </>
          )}
          {step === "confirm" && (
            <ConfirmStep
              busy={busy}
              onYes={() => act({ kind: "confirm", confirmationId }, () => sendConfirm(token, confirmationId))}
              onCancel={cancelStep}
            />
          )}
          {step === "reject" && (
            <CommentForm
              label="Tulis apa yang belum sesuai"
              submitLabel="Kirim masukan"
              placeholder="Contoh: angka total masih salah"
              hint="Setelah dikirim, tim akan mengerjakannya lagi."
              requiredMsg={MSG_REJECT_REQUIRED}
              busy={busy}
              error={error}
              autoFocus
              resetKey={sent}
              onCancel={cancelStep}
              onSubmit={(c) => act({ kind: "reject", confirmationId, text: c }, () => sendReject(token, confirmationId, c))}
            />
          )}
          {step !== "reject" && error && errorBox(error)}
        </section>
      )}

      {vm.waitingOthers && (
        <section aria-labelledby="wait-h" className="flex flex-col gap-2 rounded-card border border-border bg-surface px-4 py-3">
          <h2 id="wait-h" className="text-xl font-bold">
            {MSG_YOU_CONFIRMED}
          </h2>
          {progress && <p>{progress}</p>}
          {deadline && <p className="text-base text-muted">Bila ada yang belum menjawab sampai {deadline}, permintaan ini otomatis ditandai selesai.</p>}
        </section>
      )}

      {vm.keptText !== null && !vm.showReply && (
        <section aria-labelledby="kept-h" className="flex flex-col gap-2">
          <h2 id="kept-h" className="text-xl font-bold">
            Pesan Anda belum terkirim
          </h2>
          <p>{MSG_KEPT_CLOSED}</p>
          <textarea
            readOnly
            aria-labelledby="kept-h"
            value={vm.keptText}
            rows={4}
            onFocus={(e) => e.currentTarget.select()}
            className="min-h-28 w-full resize-y rounded-control border border-border-strong bg-bg px-3 py-2 text-lg text-text"
          />
        </section>
      )}

      {vm.showReply && (
        <section aria-labelledby="reply-h" className="flex flex-col gap-3">
          {replyCollapsed ? (
            <Button size="lg" variant="secondary" onClick={() => setReplyOpen(true)} className="text-lg">
              Tambah pesan
            </Button>
          ) : (
            <>
              <h2 id="reply-h" className="text-xl font-bold">
                Ada yang ingin disampaikan?
              </h2>
              {vm.keptText !== null && <p>{MSG_KEPT_REPLY}</p>}
              <CommentForm
                // Remount per result so a kept text is put in a fresh box.
                key={sent}
                label="Balasan Anda"
                submitLabel="Kirim balasan"
                requiredMsg={MSG_REPLY_REQUIRED}
                busy={busy}
                error={error}
                autoFocus={last?.kind === "reject"}
                resetKey={sent}
                initialText={vm.keptText ?? ""}
                onSubmit={(c) => act({ kind: "reply" }, () => sendReply(token, c))}
              />
            </>
          )}
        </section>
      )}

      <Thread entries={r.thread} />
    </div>
  );
}
