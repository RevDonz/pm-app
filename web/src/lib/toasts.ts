// Toast rules for remote changes (spec §6.5 "Umpan balik realtime"):
// never for your own actions, at most 3 visible, each for 4 s, events from the
// same person within 2 s merge into "{name} membuat {n} perubahan", and the
// timers stop while the pointer (or focus) is on the toasts.
//
// The queue is pure (injectable clock); Toasts.tsx renders the app instance.

export const TOAST_TTL_MS = 4000;
export const TOAST_MERGE_MS = 2000;
export const TOAST_MAX = 3;

export interface ToastEvent {
  actorId: string;
  actorName: string;
  /** Full sentence shown for a single change, e.g. "Ani memindahkan BIL-12 ke Done". */
  text: string;
}

export interface Toast {
  id: number;
  actorId: string;
  text: string;
  count: number;
}

interface Entry extends Toast {
  actorName: string;
  lastAt: number; // wall clock, for the merge window
  expiresAt: number; // active clock (wall clock minus paused time)
}

export interface ToastQueue {
  push(evt: ToastEvent): void;
  visible(): Toast[];
  dismiss(id: number): void;
  pause(): void;
  resume(): void;
  /** Milliseconds until the next toast expires; null when none or paused. */
  msUntilNextExpiry(): number | null;
  setSelf(userId: string | null): void;
  subscribe(listener: () => void): () => void;
}

export function createToastQueue({ now, selfId = null }: { now: () => number; selfId?: string | null }): ToastQueue {
  let self = selfId;
  let entries: Entry[] = [];
  let nextId = 1;
  let pausedAt: number | null = null;
  let pausedTotal = 0;
  const listeners = new Set<() => void>();

  const active = () => (pausedAt ?? now()) - pausedTotal;
  const notify = () => listeners.forEach((l) => l());
  const prune = () => {
    const t = active();
    entries = entries.filter((e) => e.expiresAt > t);
  };

  return {
    push(evt) {
      if (self !== null && evt.actorId === self) return;
      prune();
      const t = now();
      const same = entries.find((e) => e.actorId === evt.actorId && t - e.lastAt <= TOAST_MERGE_MS);
      if (same) {
        same.count++;
        same.text = `${same.actorName} membuat ${same.count} perubahan`;
        same.lastAt = t;
        same.expiresAt = active() + TOAST_TTL_MS;
      } else {
        entries.push({
          id: nextId++,
          actorId: evt.actorId,
          actorName: evt.actorName,
          text: evt.text,
          count: 1,
          lastAt: t,
          expiresAt: active() + TOAST_TTL_MS,
        });
        if (entries.length > TOAST_MAX) entries = entries.slice(-TOAST_MAX);
      }
      notify();
    },
    visible() {
      prune();
      return entries.map(({ id, actorId, text, count }) => ({ id, actorId, text, count }));
    },
    dismiss(id) {
      entries = entries.filter((e) => e.id !== id);
      notify();
    },
    pause() {
      if (pausedAt === null) pausedAt = now();
    },
    resume() {
      if (pausedAt === null) return;
      pausedTotal += now() - pausedAt;
      pausedAt = null;
      notify();
    },
    msUntilNextExpiry() {
      prune();
      if (pausedAt !== null || entries.length === 0) return null;
      return Math.min(...entries.map((e) => e.expiresAt)) - active();
    },
    setSelf(userId) {
      self = userId;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The app-wide queue rendered by components/shell/Toasts.tsx. */
export const toastQueue = createToastQueue({ now: () => Date.now() });
