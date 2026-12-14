// Keyboard shortcuts (spec §5.11): when a single-key shortcut may fire, the
// "G then X" sequences, what each key means, and the per-device off switch
// ("Pintasan satu tombol", WCAG 2.1.4). Ctrl+K / ⌘K (the palette's own
// capture listener) and Esc (every dialog's own) are never handled here, so
// they work whatever this says. The provider (components/shortcuts) runs the
// actions.

import { useSyncExternalStore } from "react";
import type { CommandId } from "@/components/palette/commands";
import { ENABLED_LAYOUTS, LAYOUT_META } from "./layouts";

/** localStorage key of the "Pintasan satu tombol" setting: "off" switches the single-key shortcuts off. */
export const SHORTCUTS_KEY = "pm-shortcuts";
/** How long a pressed G waits for its second key. */
export const CHORD_TIMEOUT_MS = 1_000;

/** Where typing happens: text inputs (not checkboxes, radios or buttons), textareas, selects, editors (TipTap). */
const TYPING =
  "input:not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit']):not([type='reset']), textarea, select, [contenteditable]:not([contenteditable='false'])";
const DIALOGS = '[role="dialog"], [role="alertdialog"]';
/** The task panel marks itself (ItemPanel: the sheet's dialog, or the Intake page's inline section). */
const PANEL = "[data-item-panel]";

/** A widget whose own keys these are: a letter typed on a Tabel cell does nothing (spec §5.2). */
const KEY_OWNER = "[data-shortcut-block]";

/** The task panel: marked data-item-panel; a dialog holding the panel heading still counts (fallback). */
export function isTaskPanel(el: Element): boolean {
  return el.matches(PANEL) || (el.matches(DIALOGS) && el.querySelector("[data-panel-heading]") !== null);
}

/** The open task panel (the sheet, or the Intake page's inline panel), if any. Also while it is loading or says "not found". */
export function openTaskPanel(doc: Document = document): Element | null {
  const marked = doc.querySelector(PANEL);
  if (marked) return marked;
  for (const d of doc.querySelectorAll(DIALOGS)) if (isTaskPanel(d)) return d;
  return null;
}

/** Open dialogs other than the task panel (a prompt over it, the help overlay, a popover, the palette). */
function otherDialogs(doc: Document): Element[] {
  return [...doc.querySelectorAll(DIALOGS)].filter((d) => !isTaskPanel(d));
}

function typingIn(el: unknown): boolean {
  if (!(el instanceof Element)) return false;
  return (el instanceof HTMLElement && el.isContentEditable) || el.closest(TYPING) !== null;
}

/**
 * True when a single-key shortcut must not fire: during an IME composition,
 * while typing (focus in a text input, textarea, select or contenteditable,
 * e.g. TipTap), on an element inside `[data-shortcut-block]` (the Tabel's grid),
 * with a menu open, or with a dialog open other than the task
 * panel (`[role=dialog]:not([data-item-panel])`; the panel never blocks: its
 * task is what S, A, I, P and L act on).
 */
export function isShortcutBlocked(e: KeyboardEvent): boolean {
  if (e.isComposing || e.keyCode === 229) return true;
  const doc = e.target instanceof Node && e.target.ownerDocument ? e.target.ownerDocument : document;
  if (typingIn(e.target) || typingIn(doc.activeElement)) return true;
  // The key's target, not the focus: the palette's "Buat task baru" sends its N to the document while a cell has the focus.
  if (e.target instanceof Element && e.target.closest(KEY_OWNER)) return true;
  // A menu's letters are its own type-ahead.
  if (doc.querySelector('[role="menu"]') || (doc.activeElement instanceof Element && doc.activeElement.closest('[role="menu"], [role="menubar"]'))) return true;
  return otherDialogs(doc).length > 0;
}

/** Keys that never interrupt a waiting G (a lone Shift on the way to the second key). */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "OS"]);

/**
 * "G then X" within `timeoutMs`: the second key's keydown answers
 * { chord: "g x" } (the caller swallows it, so `G A` never also runs `A`),
 * every other key null. A key that is not a single character (Esc, Tab, the
 * arrows) cancels a waiting G and is left alone. Feed it only keys that may
 * be shortcuts (not blocked, no Ctrl/⌘/Alt).
 */
export function createChordMatcher(timeoutMs = CHORD_TIMEOUT_MS, now: () => number = () => Date.now()): (e: KeyboardEvent) => { chord: string } | null {
  let gAt: number | null = null;
  return (e) => {
    if (MODIFIER_KEYS.has(e.key)) return null;
    const t = now();
    const waiting = gAt !== null && t - gAt <= timeoutMs;
    gAt = null;
    if (e.key.length !== 1) return null;
    const k = e.key.toLowerCase();
    if (waiting) return { chord: `g ${k}` };
    if (k === "g") gAt = t;
    return null;
  };
}

/** The navigation sequences: G then the key → the palette command. The layouts' come from the registry (enabled ones only, R15). */
export const CHORDS: Readonly<Record<string, CommandId>> = {
  ...Object.fromEntries(ENABLED_LAYOUTS.map((l) => [`g ${LAYOUT_META[l].chordKey}`, LAYOUT_META[l].command])),
  "g c": "go-cycles",
  "g m": "go-modules",
  "g t": "go-intake",
  "g h": "go-pages",
  "g r": "go-analytics",
  "g a": "go-archive",
  "g i": "go-inbox",
};

/** Keys acting on the open task panel (never on a hovered card). */
export const TASK_KEYS: Readonly<Record<string, CommandId>> = {
  s: "status",
  a: "assign",
  i: "assign-me",
  p: "priority",
  l: "labels",
};

export type ShortcutAction =
  | { kind: "help" }
  | { kind: "new-task" }
  | { kind: "search" }
  | { kind: "command"; id: CommandId }
  /** The second key of a sequence nobody knows: swallowed, nothing runs. */
  | { kind: "swallow" };

export interface ResolverOptions {
  /** "Pintasan satu tombol" is on (read on every key, so the setting applies at once). */
  enabled: () => boolean;
  /** A task panel is open. */
  panelOpen: () => boolean;
  timeoutMs?: number;
  now?: () => number;
}

/** Keys matched by their character, wherever the layout puts them (with or without Shift). */
const SHIFTED_OK = new Set(["?", "/"]);

/**
 * What a keydown means as a shortcut, or null. Never anything for Ctrl/⌘/Alt
 * combinations (the browser's, and Ctrl+K the palette's), a held key, Esc, or
 * anything while shortcuts are switched off or blocked.
 */
export function createShortcutResolver(opts: ResolverOptions): (e: KeyboardEvent) => ShortcutAction | null {
  const chord = createChordMatcher(opts.timeoutMs, opts.now);
  return (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return null;
    if (!opts.enabled() || isShortcutBlocked(e)) return null;
    if (e.shiftKey && !SHIFTED_OK.has(e.key) && !MODIFIER_KEYS.has(e.key)) return null;
    const c = chord(e);
    if (c) {
      const id = CHORDS[c.chord];
      return id ? { kind: "command", id } : { kind: "swallow" };
    }
    if (e.key === "?") return { kind: "help" };
    if (e.key === "/") return { kind: "search" };
    const k = e.key.toLowerCase();
    if (k === "n") return { kind: "new-task" };
    const task = TASK_KEYS[k];
    if (task && opts.panelOpen()) return { kind: "command", id: task };
    return null;
  };
}

// --- "Pintasan satu tombol": per device, default on.

const listeners = new Set<() => void>();

/** The setting as stored on this device (on unless switched off; on when storage is unavailable). */
export function singleKeyShortcutsOn(): boolean {
  try {
    return localStorage.getItem(SHORTCUTS_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSingleKeyShortcuts(on: boolean): void {
  try {
    if (on) localStorage.removeItem(SHORTCUTS_KEY);
    else localStorage.setItem(SHORTCUTS_KEY, "off");
  } catch {
    // Private mode without storage: nothing to keep.
  }
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === SHORTCUTS_KEY || e.key === null) cb();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** The "Pintasan satu tombol" setting and its setter (other tabs follow through the storage event). */
export function useSingleKeyShortcuts(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, singleKeyShortcutsOn, () => true);
  return [on, setSingleKeyShortcuts];
}

/** True on a Mac (iPhone/iPad too): ⌘ instead of Ctrl in key hints. */
export function isMac(nav: Pick<Navigator, "platform" | "userAgent"> | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  if (!nav) return false;
  return /Mac|iPhone|iPad|iPod/i.test(nav.platform || nav.userAgent);
}

const PANEL_CLOSE_GIVE_UP_MS = 30_000;
/** With the panel still open and no prompt over it this long after "Tutup", the user chose to stay. */
export const PANEL_STAYED_MS = 600;
const POLL_MS = 50;

/** The page's own quick add (inside main: the panel's inputs are portaled outside it), shown and enabled. */
export function pageQuickAdd(doc: Document = document): HTMLInputElement | null {
  for (const el of doc.querySelectorAll<HTMLInputElement>("main input[data-quick-add]")) {
    if (!el.disabled && el.isConnected && (el.offsetParent !== null || el.getClientRects().length > 0)) return el;
  }
  return null;
}

let pending: (() => void) | null = null;

/** Stops a waiting afterTaskPanelCloses (unmount, navigation). */
export function cancelAfterTaskPanelCloses(): void {
  pending?.();
}

/**
 * Runs `then` once no task panel sheet is open: at once without one (or with
 * the Intake page's inline panel, which leaves the page usable); with one, the
 * panel is closed through its own "Tutup" button (so unsaved text still asks
 * first) and `then` runs after every dialog is gone. Nothing runs when the
 * user keeps the panel open ("Lanjut menyunting"), after 30 s, or once
 * cancelled; a new call cancels the one before. Returns the cancel function.
 */
export function afterTaskPanelCloses(then: () => void, doc: Document = document): () => void {
  pending?.();
  const panel = openTaskPanel(doc);
  if (!panel || !panel.matches(DIALOGS)) {
    then();
    return () => {};
  }
  // Its own close button (a direct child): a failed upload row's "Tutup" comes earlier in the DOM.
  panel.querySelector<HTMLButtonElement>(':scope > button[aria-label="Tutup"]')?.click();
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let live = true;
  const cancel = () => {
    live = false;
    clearTimeout(timer);
    if (pending === cancel) pending = null;
  };
  pending = cancel;
  const tick = () => {
    if (!live) return;
    const stillOpen = openTaskPanel(doc);
    const others = otherDialogs(doc).length;
    if (!stillOpen && others === 0) {
      // Radix gives focus back on the next tick after the dialog unmounts; focus after that.
      timer = setTimeout(() => {
        if (!live) return;
        cancel();
        then();
      }, 0);
      return;
    }
    const elapsed = Date.now() - start;
    if (elapsed > PANEL_CLOSE_GIVE_UP_MS || (stillOpen && others === 0 && elapsed > PANEL_STAYED_MS)) return cancel();
    timer = setTimeout(tick, POLL_MS);
  };
  tick();
  return cancel;
}
