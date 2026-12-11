export type EmailKind = "assigned" | "mentioned" | "commented" | "requester_replied" | "status_changed";

/** Canonical order, same as the API. */
export const EMAIL_KINDS: { kind: EmailKind; label: string }[] = [
  { kind: "assigned", label: "Anda di-assign ke task" },
  { kind: "mentioned", label: "Anda di-mention" },
  { kind: "commented", label: "Ada komentar baru di task yang Anda ikuti" },
  { kind: "requester_replied", label: "Pemohon membalas" },
  { kind: "status_changed", label: "Status task yang Anda ikuti berubah" },
];

export const DEFAULT_EMAIL_KINDS: EmailKind[] = ["assigned", "mentioned", "requester_replied"];

export function toggleKind(kinds: EmailKind[], kind: EmailKind, on: boolean): EmailKind[] {
  const set = new Set(kinds);
  if (on) set.add(kind);
  else set.delete(kind);
  return EMAIL_KINDS.map((k) => k.kind).filter((k) => set.has(k));
}

export interface SaveQueue {
  push(kinds: EmailKind[]): void;
  saving(): boolean;
  /** The last set the server confirmed (the starting set until then). */
  confirmed(): EmailKind[];
  /** True when the most recent request failed and nothing newer was sent since. */
  failed(): boolean;
  subscribe(l: () => void): () => void;
}

/**
 * One request in flight; pushes made meanwhile coalesce to the newest set and go out after it.
 * saving() stays true until the last request settles, so the UI never flickers between them.
 */
export function createSaveQueue(send: (kinds: EmailKind[]) => Promise<EmailKind[]>, initial: EmailKind[] = DEFAULT_EMAIL_KINDS): SaveQueue {
  let confirmed = initial;
  let pending: EmailKind[] | null = null;
  let inflight = false;
  let failed = false;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  async function run() {
    inflight = true;
    while (pending) {
      const next = pending;
      pending = null;
      try {
        confirmed = await send(next);
        failed = false;
      } catch {
        failed = true; // `confirmed` still holds what the server last accepted
      }
    }
    inflight = false;
    emit();
  }

  return {
    push(kinds) {
      pending = kinds;
      failed = false;
      if (inflight) return;
      emit();
      void run();
    },
    saving: () => inflight || pending !== null,
    confirmed: () => confirmed,
    failed: () => failed,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}
