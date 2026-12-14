"use client";

import { useEffect, useRef, useState } from "react";
import { clearImportMark, isUncertain, markImport, readImportMark, type ImportSource } from "@/lib/importRun";

export interface ImportRun<R> {
  /** When the running import started (Date.now()), or null. */
  since: number | null;
  /** The last refusal (nothing was written by that attempt), or null. */
  error: unknown;
  /** An attempt's answer was lost: it may have been written. Stays until an import answers with a result. */
  uncertain: boolean;
  result: R | null;
}

const IDLE = { since: null, error: null, uncertain: false, result: null };

/**
 * One import at a time from this wizard: a second press while one runs does nothing (a ref, so even before
 * React renders). While it runs, the tab asks before closing and carries a mark, so a reload lands on the
 * UNCERTAIN state instead of an empty wizard. Leaving the page inside the app does not stop the request.
 */
export function useImportRun<R>({ userId, projectId, source }: { userId: string; projectId: string; source: ImportSource }) {
  const [run, setRun] = useState<ImportRun<R>>(IDLE);
  const lock = useRef(false);
  const running = run.since !== null;

  useEffect(() => {
    if (!running) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [running]);

  async function start(send: () => Promise<R>): Promise<void> {
    if (lock.current) return;
    lock.current = true;
    const before = run.uncertain;
    // Another file's lost import, set aside when this one was picked: a refusal here says nothing about it.
    const prior = readImportMark(userId, projectId);
    markImport(userId, projectId, source);
    setRun({ since: Date.now(), error: null, uncertain: before, result: null });
    try {
      const result = await send();
      clearImportMark(userId, projectId);
      setRun({ ...IDLE, result });
    } catch (err) {
      const lost = isUncertain(err);
      if (!lost && !before) {
        if (prior) markImport(userId, projectId, prior);
        else clearImportMark(userId, projectId);
      }
      setRun({ since: null, error: lost ? null : err, uncertain: lost || before, result: null });
    } finally {
      lock.current = false;
    }
  }

  return {
    run,
    start,
    /** The refusal was read (the user goes to another step). */
    dismissError: () => setRun((r) => (r.error === null ? r : { ...r, error: null })),
    /** The user saw for themselves (Buka papan): a later visit starts clean. */
    forget: () => clearImportMark(userId, projectId),
    /** Back to the beginning for another file. The tab mark of a lost import stays. */
    reset: () => setRun(IDLE),
  };
}
