"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { isLostAnswer } from "@/lib/api";
import { webhookErrorText, webhooksKey } from "@/lib/webhooks";

/**
 * One write at a time for a webhook's buttons and confirmations: `busy` for the button, the api's message for
 * the FormError (the button stays usable, so a 429 or 503 project_busy can be tried again), and the list
 * reloaded whether it worked or not. `lostText`: what to say when no answer came, if the general text does not do.
 */
export function useWebhookAction(projectId: string, lostText?: string) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  /** Runs `write` unless one is running; `name` says which button spins. */
  async function run<T>(name: string, write: () => Promise<T>, done: (out: T) => void, failed?: (err: unknown) => void): Promise<void> {
    if (running.current) return;
    running.current = true;
    setBusy(name);
    setError(null);
    try {
      const out = await write();
      done(out);
    } catch (err) {
      const e = webhookErrorText(err);
      setError((isLostAnswer(err) && lostText) || (e.form ?? e.url ?? e.description ?? e.events ?? null));
      failed?.(err);
    } finally {
      running.current = false;
      setBusy(null);
      void qc.invalidateQueries({ queryKey: webhooksKey(projectId) });
    }
  }
  return { busy, error, run };
}
