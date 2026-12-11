import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const palette = vi.hoisted(() => ({
  open: vi.fn(),
  registerShortcutsHelp: vi.fn(() => () => {}),
  run: vi.fn(() => false),
  offers: vi.fn(() => false),
}));
vi.mock("@/components/palette/PaletteProvider", () => ({ usePalette: () => palette }));
vi.mock("next/navigation", () => ({ usePathname: () => "/p/BIL" }));

import { ShortcutsProvider } from "./ShortcutsProvider";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  palette.run.mockClear();
  palette.offers.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

/**
 * The provider's own keydown listeners (capture, bubble), called with a trusted-looking N: jsdom cannot
 * dispatch a trusted event, and the provider ignores synthetic keys.
 */
function pressN() {
  const e = {
    type: "keydown", key: "n", code: "KeyN", isTrusted: true, target: document.body, defaultPrevented: false,
    ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, keyCode: 78,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
  act(() => {
    for (const [l] of listeners.filter(([, capture]) => capture)) l(e as unknown as KeyboardEvent);
    for (const [l] of listeners.filter(([, capture]) => !capture)) l(e as unknown as KeyboardEvent);
  });
}

let listeners: [(e: KeyboardEvent) => void, boolean][] = [];
beforeEach(() => {
  listeners = [];
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, l: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
    if (type === "keydown") listeners.push([l as (e: KeyboardEvent) => void, typeof opts === "object" ? !!opts.capture : !!opts]);
    add(type, l, opts);
  });
});
afterEach(() => vi.restoreAllMocks());

/** An open task sheet with its own Tutup, like ItemPanel's. */
function taskSheet(onClose: () => void) {
  const panel = document.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.dataset.itemPanel = "";
  const close = document.createElement("button");
  close.setAttribute("aria-label", "Tutup");
  close.addEventListener("click", onClose);
  panel.append(close);
  document.body.append(panel);
}

test("N with nothing to create (an archived project: no quick add, no 'Buat task baru') leaves the open panel alone", () => {
  act(() => root.render(<ShortcutsProvider>{null}</ShortcutsProvider>));
  const closed = vi.fn();
  taskSheet(closed);
  palette.offers.mockReturnValue(false);
  pressN();
  expect(palette.offers).toHaveBeenCalledWith("new-task");
  expect(closed).not.toHaveBeenCalled();
  expect(palette.run).not.toHaveBeenCalled();

  // Offered (a cycle page: to the board): the panel closes first, as before.
  palette.offers.mockReturnValue(true);
  pressN();
  expect(closed).toHaveBeenCalledTimes(1);
});
