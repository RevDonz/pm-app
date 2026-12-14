import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const palette = vi.hoisted(() => ({
  open: vi.fn(),
  registerShortcutsHelp: vi.fn(() => () => {}),
  run: vi.fn(() => false),
  offers: vi.fn(() => false),
  isOpen: vi.fn(() => false),
}));
vi.mock("@/components/palette/PaletteProvider", () => ({ usePalette: () => palette }));
vi.mock("next/navigation", () => ({ usePathname: () => "/p/BIL" }));

import { ENABLED_LAYOUTS, LAYOUT_META } from "@/lib/layouts";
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

/** A trusted-looking key through the provider's capture listener; whether the provider took it from everyone else. */
function capture(key: string, init: { isComposing?: boolean } = {}): boolean {
  let stopped = false;
  const e = {
    type: "keydown", key, code: "", isTrusted: true, target: document.body, defaultPrevented: false,
    ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, keyCode: 0, ...init,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
  };
  for (const [l] of listeners.filter(([, c]) => c)) l(e as unknown as KeyboardEvent);
  return e.defaultPrevented && stopped;
}
const help = () => document.querySelector("[data-shortcuts-help]");

test("Esc right after ? closes the overlay and never reaches the task panel under it", () => {
  act(() => root.render(<ShortcutsProvider>{null}</ShortcutsProvider>));
  // Nothing open: Esc is not the provider's.
  act(() => void expect(capture("Escape")).toBe(false));

  act(() => {
    expect(capture("?")).toBe(true);
    expect(capture("Escape")).toBe(true); // same tick: Radix has not made the overlay the top layer yet
  });
  expect(help()).toBeNull();

  act(() => void capture("?"));
  expect(help()).not.toBeNull();
  // An IME's Esc, and Esc while the palette is open over the overlay, are not the overlay's.
  act(() => void expect(capture("Escape", { isComposing: true })).toBe(false));
  palette.isOpen.mockReturnValue(true);
  act(() => void expect(capture("Escape")).toBe(false));
  expect(help()).not.toBeNull();
  palette.isOpen.mockReturnValue(false);
  act(() => void expect(capture("Escape")).toBe(true));
  expect(help()).toBeNull();
  act(() => void expect(capture("Escape")).toBe(false));
});

test("the overlay's Navigasi group lists the enabled layouts first, then the project pages and the Inbox (§5.1)", () => {
  act(() => root.render(<ShortcutsProvider>{null}</ShortcutsProvider>));
  act(() => void capture("?"));
  const nav = [...help()!.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Navigasi (G lalu …)")!;
  const rows = [...nav.querySelectorAll("dl > div")].map((r) => `${r.querySelector("dt")!.textContent}=${r.querySelector("dd")!.textContent}`);
  expect(rows.slice(0, ENABLED_LAYOUTS.length)).toEqual(ENABLED_LAYOUTS.map((l) => `Ke ${LAYOUT_META[l].label}=Glalu${LAYOUT_META[l].chordKey.toUpperCase()}`));
  expect(rows.slice(ENABLED_LAYOUTS.length)).toEqual(["Ke Siklus=GlaluC", "Ke Modul=GlaluM", "Ke Intake=GlaluT", "Ke Halaman=GlaluH", "Ke Analitik=GlaluR", "Ke Arsip=GlaluA", "Buka Inbox=GlaluI"]);
});

test("the overlay's Tabel group (§5.1)", () => {
  act(() => root.render(<ShortcutsProvider>{null}</ShortcutsProvider>));
  act(() => void capture("?"));
  const sheet = [...help()!.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Tabel")!;
  const rows = [...sheet.querySelectorAll("dl > div")].map((r) => `${r.querySelector("dt")!.textContent}=${r.querySelector("dd")!.textContent}`);
  expect(rows).toEqual(["Pindah sel=Panah", "Ubah sel=EnteratauF2", "Batal=Esc", "Ke awal atau akhir tabel=CtrlHomeatauCtrlEnd"]);
});

test("the overlay's Gantt group (§5.4)", () => {
  act(() => root.render(<ShortcutsProvider>{null}</ShortcutsProvider>));
  act(() => void capture("?"));
  const gantt = [...help()!.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === "Gantt")!;
  const keys = (r: Element) => [...r.querySelectorAll("kbd")].map((x) => (x.querySelector("[aria-hidden]") ?? x).textContent);
  const rows = [...gantt.querySelectorAll("dl > div")].map((r) => [r.querySelector("dt")!.textContent, keys(r)]);
  expect(rows).toEqual([
    ["Pindah task", ["↑", "↓"]],
    ["Geser satu hari", ["←", "→"]],
    ["Ubah tenggat", ["Shift", "←", "Shift", "→"]],
    ["Ubah tanggal mulai", ["[", "]"]],
    ["Buka task", ["Enter"]],
  ]);
});
