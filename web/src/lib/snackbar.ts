// The action snackbar (spec §5.3): feedback for your OWN action, with one
// optional action (Urungkan). Separate from the realtime toasts (lib/toasts.ts),
// which never show your own actions. One at a time: a new one replaces it.
// Rendered by components/ui/Snackbar.tsx (mounted once in the AppShell; while
// a modal task sheet is open it renders inside the sheet, see SnackbarHost).

/** How long a snackbar stays (the clock stops while it is hovered or focused). */
export const SNACKBAR_MS = 10_000;

export interface SnackbarAction {
  label: string;
  run: () => void;
}

export interface SnackbarOptions {
  text: string;
  action?: SnackbarAction;
  /**
   * The board column the action came from: when the snackbar closes with focus
   * in it (or nowhere), focus goes to `[data-column-heading="{statusId}"]`.
   */
  statusId?: string;
  /**
   * Where focus goes instead when that heading is not on screen (the List view,
   * the Arsip page): a CSS selector, e.g. the archive's search box. Failing both,
   * the page's main region (AppShell's <main>).
   */
  focusFallback?: string;
  /** Stays until its action or dismissSnackbar(id): no clock, no close button; another one only covers it. */
  sticky?: boolean;
}

export interface SnackbarEntry extends SnackbarOptions {
  /** Changes with every showSnackbar, so the same text shown twice restarts its clock. */
  id: number;
}

let current: SnackbarEntry | null = null;
let nextId = 1;
/** Sticky ones that another snackbar covers, the latest last. */
let held: SnackbarEntry[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function showSnackbar(opts: SnackbarOptions): void {
  if (current?.sticky) held.push(current);
  current = { ...opts, id: nextId++ };
  notify();
}

/** Closes the shown snackbar (any, or only the one with `id`, also a covered one). */
export function dismissSnackbar(id?: number): void {
  if (id !== undefined) held = held.filter((e) => e.id !== id);
  if (current === null || (id !== undefined && current.id !== id)) return;
  current = held.pop() ?? null;
  notify();
}

export function getSnackbar(): SnackbarEntry | null {
  return current;
}

export function subscribeSnackbar(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// --- Where the snackbar renders. A modal task sheet hides the rest of the page
// from screen readers (Radix sets aria-hidden on it) and closes on a pointer
// down outside it, so while one is open the snackbar renders inside it: the
// sheet registers a host element (SnackbarHost), the latest one wins.
const hosts: HTMLElement[] = [];

/** Makes `el` the snackbar's host until the returned function runs. */
export function registerSnackbarHost(el: HTMLElement): () => void {
  hosts.push(el);
  notify();
  return () => {
    const i = hosts.lastIndexOf(el);
    if (i === -1) return;
    hosts.splice(i, 1);
    notify();
  };
}

/** The element the snackbar renders in, or null for its own place in the AppShell. */
export function getSnackbarHost(): HTMLElement | null {
  return hosts.at(-1) ?? null;
}
