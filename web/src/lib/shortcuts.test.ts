import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { paletteKeyAction } from "./palette";
import {
  createChordMatcher,
  createShortcutResolver,
  isMac,
  isShortcutBlocked,
  setSingleKeyShortcuts,
  SHORTCUTS_KEY,
  singleKeyShortcutsOn,
  type ShortcutAction,
} from "./shortcuts";

/** A keydown dispatched at `target` (default: the body), as the browser would deliver it. */
function press(key: string, init: KeyboardEventInit & { target?: Element } = {}): KeyboardEvent {
  const { target = document.body, ...rest } = init;
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...rest });
  target.dispatchEvent(e);
  return e;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, parent: Element = document.body): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent.appendChild(node);
  return node;
}

/** The task panel as ItemPanel renders it: a dialog holding the panel heading. */
function taskPanel(): HTMLElement {
  const d = el("div", { role: "dialog" });
  el("h2", { "data-panel-heading": "", tabindex: "-1" }, d);
  return d;
}

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});
afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("isShortcutBlocked", () => {
  test("isShortcutBlocked: input, textarea, select, contenteditable and a non-panel dialog block; the task panel does not", () => {
    expect(isShortcutBlocked(press("n"))).toBe(false);

    for (const tag of ["input", "textarea", "select"] as const) {
      const field = el(tag);
      field.focus();
      expect(isShortcutBlocked(press("n", { target: field })), tag).toBe(true);
      field.remove();
    }

    // TipTap: focus sits in a contenteditable, keys arrive at a child node.
    const editor = el("div", { contenteditable: "true" });
    const para = el("p", {}, editor);
    expect(isShortcutBlocked(press("n", { target: para })), "contenteditable").toBe(true);
    editor.remove();

    // The task panel does not block: its task is what the shortcuts act on.
    const panel = taskPanel();
    const heading = panel.querySelector<HTMLElement>("[data-panel-heading]")!;
    heading.focus();
    expect(isShortcutBlocked(press("s", { target: heading }))).toBe(false);
    // Marked explicitly, too.
    panel.remove();
    el("section", { role: "dialog", "data-item-panel": "" });
    expect(isShortcutBlocked(press("s"))).toBe(false);

    // Any other dialog (a workflow dialog over the panel, the help overlay, a popover) blocks.
    el("div", { role: "alertdialog" });
    expect(isShortcutBlocked(press("s"))).toBe(true);
  });

  test("an open menu and an IME composition block too", () => {
    const menu = el("div", { role: "menu" });
    expect(isShortcutBlocked(press("a"))).toBe(true);
    menu.remove();
    expect(isShortcutBlocked(press("a"))).toBe(false);
    expect(isShortcutBlocked(press("a", { isComposing: true }))).toBe(true);
    expect(isShortcutBlocked(press("Process", { keyCode: 229 } as KeyboardEventInit))).toBe(true);
  });
});

describe("sequences", () => {
  test("G then A within 1 s navigates to Arsip and A is swallowed; after 1 s G expires", () => {
    let now = 0;
    // A task panel is open, so A alone would be "Tugaskan ke…".
    taskPanel();
    const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => true, now: () => now });

    expect(resolve(press("g"))).toBeNull();
    now += 900;
    expect(resolve(press("a"))).toEqual<ShortcutAction>({ kind: "command", id: "go-archive" });
    // The sequence is over: the next A is the task's own shortcut.
    now += 10;
    expect(resolve(press("a"))).toEqual<ShortcutAction>({ kind: "command", id: "assign" });

    // After 1 s the G has expired: A is A again.
    expect(resolve(press("g"))).toBeNull();
    now += 1_001;
    expect(resolve(press("a"))).toEqual<ShortcutAction>({ kind: "command", id: "assign" });
  });

  test("every navigation sequence; an unknown second key is swallowed; Shift on the way does not cancel", () => {
    let now = 0;
    const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => false, now: () => now });
    const seq = (k: string) => {
      resolve(press("g"));
      now += 100;
      return resolve(press(k));
    };
    expect(seq("b")).toEqual({ kind: "command", id: "go-board" });
    expect(seq("l")).toEqual({ kind: "command", id: "go-list" });
    expect(seq("c")).toEqual({ kind: "command", id: "go-cycles" });
    expect(seq("m")).toEqual({ kind: "command", id: "go-modules" });
    expect(seq("t")).toEqual({ kind: "command", id: "go-intake" });
    expect(seq("i")).toEqual({ kind: "command", id: "go-inbox" });
    // G N: swallowed, so the quick add does not take focus as well.
    expect(seq("n")).toEqual({ kind: "swallow" });

    resolve(press("g"));
    expect(resolve(press("Shift", { shiftKey: true }))).toBeNull();
    expect(resolve(press("a"))).toEqual({ kind: "command", id: "go-archive" });

    // Esc cancels the waiting G and is never claimed.
    resolve(press("g"));
    expect(resolve(press("Escape"))).toBeNull();
    expect(resolve(press("a"))).toBeNull(); // no panel: plain A means nothing
  });

  test("the chord matcher on its own: the second key answers the chord", () => {
    let now = 0;
    const match = createChordMatcher(1_000, () => now);
    expect(match(press("g"))).toBeNull();
    now = 1_000;
    expect(match(press("a"))).toEqual({ chord: "g a" });
    expect(match(press("a"))).toBeNull();
  });
});

describe("keys", () => {
  test("? matches by key, also on a layout where it needs Shift", () => {
    const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => false });
    // US: Shift + Slash.
    expect(resolve(press("?", { shiftKey: true, code: "Slash" }))).toEqual({ kind: "help" });
    // German: Shift + ß (code Minus); French AZERTY: Shift + comma (code KeyM).
    expect(resolve(press("?", { shiftKey: true, code: "Minus" }))).toEqual({ kind: "help" });
    expect(resolve(press("?", { shiftKey: true, code: "KeyM" }))).toEqual({ kind: "help" });
    // Never by the key code alone: Slash without Shift is "/".
    expect(resolve(press("/", { code: "Slash" }))).toEqual({ kind: "search" });
    // German "/" is Shift+7.
    expect(resolve(press("/", { shiftKey: true, code: "Digit7" }))).toEqual({ kind: "search" });
  });

  test("task keys need an open panel; N works everywhere; Shift/Ctrl/⌘/Alt combinations and held keys are not shortcuts", () => {
    let panel = false;
    const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => panel });
    expect(resolve(press("s"))).toBeNull();
    expect(resolve(press("n"))).toEqual({ kind: "new-task" });
    panel = true;
    expect(resolve(press("s"))).toEqual({ kind: "command", id: "status" });
    expect(resolve(press("i"))).toEqual({ kind: "command", id: "assign-me" });
    expect(resolve(press("p"))).toEqual({ kind: "command", id: "priority" });
    expect(resolve(press("l"))).toEqual({ kind: "command", id: "labels" });
    // Caps Lock: the letter arrives upper-case without Shift.
    expect(resolve(press("S"))).toEqual({ kind: "command", id: "status" });
    expect(resolve(press("S", { shiftKey: true }))).toBeNull();
    expect(resolve(press("s", { ctrlKey: true }))).toBeNull();
    expect(resolve(press("s", { metaKey: true }))).toBeNull();
    expect(resolve(press("s", { altKey: true }))).toBeNull();
    expect(resolve(press("s", { repeat: true }))).toBeNull();
    const handled = new KeyboardEvent("keydown", { key: "s", cancelable: true });
    handled.preventDefault();
    expect(resolve(handled)).toBeNull();
  });
});

describe("Pintasan satu tombol", () => {
  test("single-key shortcuts can be switched off; Esc and Ctrl+K still work", () => {
    expect(singleKeyShortcutsOn()).toBe(true); // default on
    const resolve = createShortcutResolver({ enabled: singleKeyShortcutsOn, panelOpen: () => true });

    setSingleKeyShortcuts(false);
    expect(localStorage.getItem(SHORTCUTS_KEY)).toBe("off");
    for (const k of ["n", "?", "/", "s", "a", "i", "p", "l"]) expect(resolve(press(k, { shiftKey: k === "?" })), k).toBeNull();
    resolve(press("g"));
    expect(resolve(press("a"))).toBeNull();

    // Ctrl+K / ⌘K stay the palette's (its own listener), also with the switch off.
    expect(paletteKeyAction(press("k", { ctrlKey: true, code: "KeyK" }))).toBe("toggle");
    expect(paletteKeyAction(press("k", { metaKey: true, code: "KeyK" }))).toBe("toggle");
    // Esc is never claimed or prevented here, so every dialog still closes on it.
    const esc = press("Escape");
    expect(resolve(esc)).toBeNull();
    expect(esc.defaultPrevented).toBe(false);

    setSingleKeyShortcuts(true);
    expect(localStorage.getItem(SHORTCUTS_KEY)).toBeNull();
    expect(resolve(press("n"))).toEqual({ kind: "new-task" });
  });
});

test("isMac: ⌘ on Apple platforms, Ctrl elsewhere", () => {
  expect(isMac({ platform: "MacIntel", userAgent: "" })).toBe(true);
  expect(isMac({ platform: "iPhone", userAgent: "" })).toBe(true);
  expect(isMac({ platform: "Win32", userAgent: "" })).toBe(false);
  expect(isMac({ platform: "Linux x86_64", userAgent: "" })).toBe(false);
  expect(isMac({ platform: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" })).toBe(true);
});
