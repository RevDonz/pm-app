import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { paletteKeyAction } from "./palette";
import {
  afterTaskPanelCloses,
  cancelAfterTaskPanelCloses,
  createChordMatcher,
  openTaskPanel,
  pageQuickAdd,
  PANEL_STAYED_MS,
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

/** The task panel as ItemPanel renders it: a marked dialog holding the panel heading. */
function taskPanel(): HTMLElement {
  const d = el("div", { role: "dialog", "data-item-panel": "" });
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

    // The Tabel's grid keeps its letters, whatever is focused; the palette's N, sent to the document, still passes.
    const cell = el("div", { tabindex: "0" }, el("div", { "data-shortcut-block": "" }));
    cell.focus();
    expect(isShortcutBlocked(press("n", { target: cell })), "data-shortcut-block").toBe(true);
    expect(isShortcutBlocked(press("n"))).toBe(false);
    cell.parentElement!.remove();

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

  test("a panel still loading or saying 'not found' (no heading yet) does not block N, a G-sequence or ?", () => {
    // ItemPanel's sheet before the task is there: marked, but no [data-panel-heading].
    el("div", { role: "dialog", "data-item-panel": "" });
    expect(isShortcutBlocked(press("n"))).toBe(false);
    expect(openTaskPanel()).not.toBeNull();
    const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => openTaskPanel() !== null });
    expect(resolve(press("n"))).toEqual({ kind: "new-task" });
    expect(resolve(press("?", { shiftKey: true }))).toEqual({ kind: "help" });
    resolve(press("g"));
    expect(resolve(press("a"))).toEqual({ kind: "command", id: "go-archive" });
  });

  test("a plain dialog blocks; the Intake page's inline panel (a marked section) is a panel and blocks nothing", () => {
    const plain = el("div", { role: "dialog" });
    expect(isShortcutBlocked(press("n"))).toBe(true);
    plain.remove();
    const inline = el("section", { "data-item-panel": "" });
    el("h2", { "data-panel-heading": "", tabindex: "-1" }, inline);
    expect(isShortcutBlocked(press("s"))).toBe(false);
    expect(openTaskPanel()).toBe(inline);
  });

  test("checkboxes, radios and buttons are not typing", () => {
    for (const type of ["checkbox", "radio", "button", "submit", "reset"]) {
      const input = el("input", { type });
      input.focus();
      expect(isShortcutBlocked(press("n", { target: input })), type).toBe(false);
      input.remove();
    }
    const text = el("input", { type: "search" });
    text.focus();
    expect(isShortcutBlocked(press("n", { target: text }))).toBe(true);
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
    expect(seq("h")).toEqual({ kind: "command", id: "go-pages" });
    expect(seq("r")).toEqual({ kind: "command", id: "go-analytics" });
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

describe("afterTaskPanelCloses", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cancelAfterTaskPanelCloses();
    vi.useRealTimers();
  });

  /** A sheet like ItemPanel's: a failed-upload row's "Tutup" inside, the sheet's own "Tutup" as a direct child. */
  function sheet(onClose: () => void) {
    const d = taskPanel();
    const row = el("div", {}, d);
    const rowClose = el("button", { "aria-label": "Tutup" }, row);
    rowClose.addEventListener("click", () => {
      throw new Error("the upload row's Tutup was clicked");
    });
    const own = el("button", { "aria-label": "Tutup" }, d);
    own.addEventListener("click", onClose);
    return d;
  }

  test("without a panel (or with the Intake page's inline one) it runs at once", () => {
    const then = vi.fn();
    afterTaskPanelCloses(then);
    expect(then).toHaveBeenCalledTimes(1);
    el("section", { "data-item-panel": "" });
    afterTaskPanelCloses(then);
    expect(then).toHaveBeenCalledTimes(2);
  });

  test("clicks the sheet's own Tutup (not an earlier one) and runs once every dialog is gone", () => {
    const then = vi.fn();
    const d = sheet(() => d.remove());
    afterTaskPanelCloses(then);
    expect(then).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(then).toHaveBeenCalledTimes(1);
  });

  test("with a draft prompt: Buang closes and then runs; Lanjut menyunting (Batal) gives up and never runs", () => {
    const then = vi.fn();
    let prompt: HTMLElement | null = null;
    const d = sheet(() => {
      prompt = el("div", { role: "dialog" }); // "Buang komentar yang belum dikirim?"
    });
    afterTaskPanelCloses(then);
    vi.advanceTimersByTime(2_000); // the user reads the prompt: still waiting
    expect(then).not.toHaveBeenCalled();
    prompt!.remove();
    d.remove(); // Buang
    vi.advanceTimersByTime(100);
    expect(then).toHaveBeenCalledTimes(1);

    const then2 = vi.fn();
    sheet(() => {
      prompt = el("div", { role: "dialog" });
    });
    afterTaskPanelCloses(then2);
    vi.advanceTimersByTime(1_000);
    prompt!.remove(); // Lanjut menyunting: the panel stays
    vi.advanceTimersByTime(PANEL_STAYED_MS + 100);
    document.querySelector("[data-item-panel]")!.remove(); // closed much later by other means
    vi.advanceTimersByTime(1_000);
    expect(then2).not.toHaveBeenCalled();
  });

  test("cancel (unmount, navigation, or a newer call) stops it", () => {
    const then = vi.fn();
    const d = sheet(() => {});
    const cancel = afterTaskPanelCloses(then);
    cancel();
    d.remove();
    vi.advanceTimersByTime(500);
    expect(then).not.toHaveBeenCalled();

    const first = vi.fn();
    const second = vi.fn();
    const d2 = sheet(() => {});
    afterTaskPanelCloses(first);
    afterTaskPanelCloses(second);
    d2.remove();
    vi.advanceTimersByTime(500);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

test("pageQuickAdd: only the page's own (in main), shown and enabled; never an input of the portaled panel", () => {
  const shown = (input: HTMLInputElement) => {
    input.getClientRects = () => [{}] as unknown as DOMRectList;
    return input;
  };
  const panel = taskPanel();
  shown(el("input", { "data-quick-add": "" }, panel)); // e.g. a sub-task quick add inside the panel
  expect(pageQuickAdd()).toBeNull();
  const main = el("main");
  const disabled = shown(el("input", { "data-quick-add": "" }, main));
  disabled.disabled = true;
  expect(pageQuickAdd()).toBeNull();
  const ok = shown(el("input", { "data-quick-add": "" }, main));
  expect(pageQuickAdd()).toBe(ok);
});

test("palette: Ke Analitik in a project, Ke Analitik semua proyek outside", async () => {
  const { buildCommands, commandHref } = await import("@/components/palette/commands");
  const go = (projectKey: string | null, fase2 = true) => buildCommands({ projectKey, fase2, fase3: false, task: null, shortcutsHelp: false }).filter((c) => c.id === "go-analytics");
  const rest = { id: "go-analytics", keys: ["G", "R"], keywords: "laporan statistik grafik" };
  expect(go("BIL")).toEqual([{ ...rest, label: "Ke Analitik" }]);
  expect(go(null)).toEqual([{ ...rest, label: "Ke Analitik semua proyek" }]);
  expect(go("BIL", false)).toEqual([]); // an api without the project tabs
  expect([commandHref("go-analytics", "BIL"), commandHref("go-analytics", "")]).toEqual(["/p/BIL/analytics", "/analytics"]);
});

describe("layout navigation", () => {
  test("palette: 'Ke Daftar' keywords are 'list baris'; only enabled layouts get 'Ke …' and G chords", async () => {
    const { buildCommands, commandHref } = await import("@/components/palette/commands");
    const { CHORDS } = await import("./shortcuts");
    const { ENABLED_LAYOUTS, isEnabledLayout, LAYOUT_META, LAYOUTS } = await import("./layouts");
    const cmds = buildCommands({ projectKey: "BIL", fase2: true, fase3: false, task: null, shortcutsHelp: false });
    const daftar = cmds.find((c) => c.id === "go-list")!;
    expect(daftar).toMatchObject({ label: "Ke Daftar", keys: ["G", "L"], keywords: "list baris" });
    for (const l of LAYOUTS) {
      const m = LAYOUT_META[l];
      const on = isEnabledLayout(l);
      const cmd = cmds.find((c) => c.id === m.command);
      if (on) expect(cmd).toEqual({ id: m.command, label: `Ke ${m.label}`, keys: ["G", m.chordKey.toUpperCase()], keywords: m.keywords });
      else expect(cmd).toBeUndefined();
      expect(CHORDS[`g ${m.chordKey}`]).toBe(on ? m.command : undefined);
      expect(commandHref(m.command, "BIL")).toBe(`/p/BIL?view=${l}`);
    }
    // The layout entries come first among the "Ke …" commands, in §5.1 order.
    const go = cmds.filter((c) => c.id.startsWith("go-")).map((c) => c.id);
    expect(go.slice(0, ENABLED_LAYOUTS.length)).toEqual(ENABLED_LAYOUTS.map((l) => LAYOUT_META[l].command));
  });
});
