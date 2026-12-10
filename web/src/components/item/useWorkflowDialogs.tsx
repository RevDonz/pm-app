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
}

/** Mutable side of the hook (one request at a time), kept out of render so the interceptor stays stable. */
class Host {
  active: Active | null = null;
  statuses: Status[] = [];
  readonly interceptor: DropInterceptor;
  constructor(private readonly show: (a: Active | null) => void) {
    this.interceptor = dialogDropInterceptor(
      (request) =>
        new Promise<MoveExtras | null>((resolve) => {
          this.active?.resolve(null); // one dialog at a time
          this.active = { request, resolve };
          this.show(this.active);
        }),
      (item) => this.statuses.find((s) => s.id === item.status_id)?.category,
    );
  }
  setStatuses(statuses: Status[]) {
    this.statuses = statuses;
  }
  dispose() {
    this.active?.resolve(null);
    this.active = null;
  }
  finish(extras: MoveExtras | null) {
    const cur = this.active;
    if (!cur) return;
    this.active = null;
    this.show(null);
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
          <AwaitingDialog key={request.item.id} item={request.item} sync={sync} onResolve={finish} onCloseWithout={() => setClosing(true)} />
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
