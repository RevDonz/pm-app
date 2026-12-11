"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { DropInterceptor, MoveExtras } from "@/components/board/useMoveItem";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Status } from "@/lib/types";
import { AwaitingDialog } from "./AwaitingDialog";
import { CancelDialog } from "./CancelDialog";
import { CloseWithoutConfirmationDialog } from "./CloseWithoutConfirmationDialog";
import { dialogDropInterceptor, type WorkflowDialogRequest } from "./dropInterceptor";

interface Active {
  request: WorkflowDialogRequest;
  resolve: (extras: MoveExtras | null) => void;
  /** The awaiting dialog stays open (busy) while its move is on the way. */
  busy: boolean;
  /** Why the move failed; the dialog keeps the typed note and shows this. */
  error: string | null;
  /** Sends the failed move again; set after a failure. */
  retry: (() => void) | null;
}

/** Mutable side of the hook (one request at a time), kept out of render so the interceptor stays stable. */
class Host {
  active: Active | null = null;
  statuses: Status[] = [];
  readonly interceptor: DropInterceptor;
  /** What the open dialog submitted again; the retried move re-enters the interceptor and is answered with it. */
  private carry: MoveExtras | null = null;
  constructor(private readonly show: (a: Active | null) => void) {
    const intercept = dialogDropInterceptor(
      (request) => {
        const cur = this.active;
        if (this.carry && cur && cur.request.kind === "awaiting" && cur.request.item.id === request.item.id) {
          const extras = this.carry;
          this.carry = null;
          return Promise.resolve(extras);
        }
        return new Promise<MoveExtras | null>((resolve) => {
          cur?.resolve(null); // one dialog at a time
          this.active = { request, resolve, busy: false, error: null, retry: null };
          this.show(this.active);
        });
      },
      (item) => this.statuses.find((s) => s.id === item.status_id)?.category,
    );
    this.interceptor = Object.assign(intercept, {
      settled: (itemId: string, outcome: { error: string | null; retry: () => void }) => {
        const cur = this.active;
        if (!cur || cur.request.kind !== "awaiting" || cur.request.item.id !== itemId) return;
        if (outcome.error === null) return this.close();
        this.carry = null;
        this.update({ busy: false, error: outcome.error, retry: outcome.retry });
      },
    });
  }
  private update(patch: Partial<Active>) {
    if (!this.active) return;
    this.active = { ...this.active, ...patch };
    this.show(this.active);
  }
  private close() {
    this.active = null;
    this.carry = null;
    this.show(null);
  }
  setStatuses(statuses: Status[]) {
    this.statuses = statuses;
  }
  dispose() {
    this.active?.resolve(null);
    this.active = null;
    this.carry = null;
  }
  /** "Kirim" in the awaiting dialog: it stays up until the move settles; a failure leaves it open for another try. */
  submitAwaiting(extras: MoveExtras | null): void {
    const cur = this.active;
    if (!cur) return;
    if (!extras) return this.finish(null);
    if (cur.busy) return;
    this.update({ busy: true, error: null });
    if (cur.retry) {
      this.carry = extras;
      cur.retry();
    } else cur.resolve(extras);
  }
  finish(extras: MoveExtras | null): void {
    const cur = this.active;
    if (!cur) return;
    // "Tutup tanpa konfirmasi" after a failed move: the first interceptor promise is spent, so send it as a retry.
    if (extras && cur.retry && cur.request.kind === "awaiting") return this.submitAwaiting(extras);
    if (cur.busy && !extras) return; // Esc or Batal while the move is on the way: it stays
    this.close();
    cur.resolve(extras);
  }
}

/**
 * Owns the workflow dialogs of one project screen. `interceptor` is stable and goes
 * to the board, the list view and the "Pindahkan ke…" menu; `dialogs` is rendered once.
 */
export function useWorkflowDialogs(sync: ProjectSync, statuses: Status[]): { interceptor: DropInterceptor; dialogs: ReactNode } {
  const [active, setActive] = useState<Active | null>(null);
  // Whether the "Tutup tanpa konfirmasi" reason dialog is open over the awaiting dialog.
  const [closing, setClosing] = useState(false);
  const [host] = useState(
    () =>
      new Host((a) => {
        setClosing(false);
        setActive(a);
      }),
  );
  useEffect(() => {
    host.setStatuses(statuses);
  }, [host, statuses]);
  // Leaving the screen with a dialog open cancels its move.
  useEffect(
    () => () => host.dispose(),
    [host],
  );
  const finish = (extras: MoveExtras | null) => host.finish(extras);
  const interceptor = host.interceptor;

  let dialogs: ReactNode = null;
  if (active) {
    const { request } = active;
    if (request.kind === "awaiting") {
      dialogs = (
        <>
          <AwaitingDialog key={request.item.id} item={request.item} sync={sync} busy={active.busy} error={active.error} onResolve={(x) => host.submitAwaiting(x)} onCloseWithout={() => setClosing(true)} />
          {closing && <CloseWithoutConfirmationDialog item={request.item} onResolve={(x) => (x ? finish(x) : setClosing(false))} />}
        </>
      );
    } else if (request.kind === "close_without_confirmation") {
      dialogs = <CloseWithoutConfirmationDialog key={request.item.id} item={request.item} onResolve={finish} />;
    } else {
      dialogs = <CancelDialog key={request.item.id} item={request.item} onResolve={finish} />;
    }
  }
  return { interceptor, dialogs };
}
