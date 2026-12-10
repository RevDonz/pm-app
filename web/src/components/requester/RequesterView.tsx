"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import {
  deriveView,
  errorText,
  fetchView,
  isInvalidLink,
  MSG_NETWORK,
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
import { InvalidLink, ResultBanner, StatusPill, Thread } from "./States";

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
  useEffect(() => {
    if (view) document.title = `${view.key} · ${view.title}`;
  }, [view]);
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
      else setError(errorText(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  if (load.kind === "loading") return <p role="status" className="py-10 text-center text-muted">Memuat…</p>;
  if (load.kind === "invalid") return <InvalidLink />;
  if (load.kind === "failed")
    return (
      <section className="flex flex-col items-center gap-3 rounded-card border border-border bg-surface p-6 text-center shadow-card">
        <p role="alert" className="text-base">{MSG_NETWORK}</p>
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
  const cancelStep = () => {
    setStep("choose");
    setError(null);
    requestAnimationFrame(() => chooseBtn.current?.focus());
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold leading-8">
          <span className="text-muted">{r.key} · </span>
          {r.title}
        </h1>
        <div>
          <StatusPill category={r.status_category} name={r.status_name} />
        </div>
      </header>

      <ResultBanner ref={result} banner={vm.banner} status={r} />

      {r.note && (
        <section aria-labelledby="note-h" className="rounded-card border border-border bg-surface px-4 py-3">
          <h2 id="note-h" className="text-sm font-semibold text-muted">
            Catatan dari tim developer
          </h2>
          <p className="mt-1 whitespace-pre-wrap break-words text-base">{r.note}</p>
        </section>
      )}

      {vm.showConfirmation && (
        <section aria-labelledby="ask-h" className="flex flex-col gap-3">
          <h2 id="ask-h" className="text-lg font-bold">
            Apakah hasilnya sudah sesuai?
          </h2>
          {step === "choose" && (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button ref={chooseBtn} size="lg" disabled={busy} onClick={() => setStep("confirm")} className="sm:flex-1">
                Sudah sesuai
              </Button>
              <Button size="lg" variant="secondary" disabled={busy} onClick={() => setStep("reject")} className="sm:flex-1">
                Belum sesuai
              </Button>
            </div>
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
              submitLabel="Kirim"
              requiredMsg={MSG_REJECT_REQUIRED}
              busy={busy}
              error={error}
              autoFocus
              resetKey={sent}
              onCancel={cancelStep}
              onSubmit={(c) => act({ kind: "reject", confirmationId }, () => sendReject(token, confirmationId, c))}
            />
          )}
          {step !== "reject" && error && (
            <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
              {error}
            </p>
          )}
        </section>
      )}

      {vm.showReply && (
        <section aria-labelledby="reply-h" className="flex flex-col gap-3">
          <h2 id="reply-h" className="text-lg font-bold">
            Ada yang ingin disampaikan?
          </h2>
          <CommentForm
            label="Balasan Anda"
            submitLabel="Kirim balasan"
            requiredMsg={MSG_REPLY_REQUIRED}
            busy={busy}
            error={error}
            resetKey={sent}
            onSubmit={(c) => act({ kind: "reply" }, () => sendReply(token, c))}
          />
        </section>
      )}

      <Thread entries={r.thread} />
    </div>
  );
}
