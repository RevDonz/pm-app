import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RevealSecret } from "./RevealSecret";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = "pm_contoh-rahasia-untuk-test";
const WARNING = "Token ini tidak bisa ditampilkan lagi. Anda harus mencabutnya dan membuat token baru.";

let host: HTMLDivElement;
let root: Root;
const onDone = vi.fn();
const writeText = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  onDone.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function Harness() {
  const [open, setOpen] = useState(true);
  return open ? (
    <RevealSecret
      secret={SECRET}
      title="Token dibuat"
      intro="Salin token ini sekarang. Token tidak akan ditampilkan lagi."
      copiedText="Token disalin."
      warning={WARNING}
      onDone={() => {
        onDone();
        setOpen(false);
      }}
    />
  ) : null;
}
const render = () => {
  act(() => root.render(<Harness />));
  act(() => vi.runAllTimers()); // Radix attaches its outside-pointer listener on the next tick
};
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const dialog = (title: string) => dialogs().find((d) => document.getElementById(d.getAttribute("aria-labelledby") ?? "")?.textContent === title);
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name);
async function press(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    vi.runAllTimers();
    await Promise.resolve();
  });
}
const esc = () =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    vi.runAllTimers();
  });
const ASK = "Tutup tanpa menyalin?";

describe("RevealSecret", () => {
  test("RevealSecret: overlay click keeps it open; Esc before Salin asks 'Tutup tanpa menyalin?'; after Salin Esc closes", async () => {
    render();
    const overlay = document.querySelector(".bg-overlay")!;
    await press(overlay);
    expect(dialog("Token dibuat")).toBeTruthy();
    expect(dialog(ASK)).toBeUndefined();
    expect(onDone).not.toHaveBeenCalled();

    await esc();
    const ask = dialog(ASK)!;
    expect(ask.textContent).toContain(WARNING);
    await press(button("Kembali", ask)!);
    expect(dialog(ASK)).toBeUndefined();
    expect(dialog("Token dibuat")).toBeTruthy();

    await press(button("Salin")!);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(SECRET);
    expect([...document.querySelectorAll('[role="status"]')].map((s) => s.textContent)).toContain("Token disalin.");

    await esc();
    expect(dialog(ASK)).toBeUndefined();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  test("× and Selesai before Salin ask too; Tutup there closes", async () => {
    render();
    await press(button("Tutup")!);
    expect(dialog(ASK)).toBeTruthy();
    await press(button("Kembali")!);
    await press(button("Selesai")!);
    const ask = dialog(ASK)!;
    // One "Tutup" only: an × named the same would mean the opposite (stay).
    expect([...ask.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Kembali", "Tutup"]);
    await press(button("Tutup", ask)!);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  test("a refused clipboard says so, keeps the guard and selects the text; copying by hand counts", async () => {
    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    render();
    await press(button("Salin")!);
    const box = document.querySelector<HTMLElement>("[data-secret]")!;
    expect(dialog("Token dibuat")!.textContent).toContain("Tidak bisa menyalin otomatis.");
    expect(window.getSelection()!.toString()).toBe(SECRET);
    await esc();
    expect(dialog(ASK)).toBeTruthy();
    await press(button("Kembali")!);

    window.getSelection()!.selectAllChildren(box);
    act(() => void box.dispatchEvent(new Event("copy", { bubbles: true })));
    await esc();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  test("no clipboard at all (http) behaves like a refusal", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    render();
    await press(button("Salin")!);
    expect(dialog("Token dibuat")!.textContent).toContain("Tidak bisa menyalin otomatis.");
    await press(button("Selesai")!);
    expect(dialog(ASK)).toBeTruthy();
  });
});
