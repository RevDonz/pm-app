import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, showSnackbar, SNACKBAR_MS } from "@/lib/snackbar";
import { Dialog, SHEET_WIDTH } from "./Dialog";
import { Snackbar, SnackbarHost, toastBottom } from "./Snackbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let heading: HTMLHeadingElement;

beforeEach(() => {
  vi.useFakeTimers();
  heading = document.createElement("h3");
  heading.tabIndex = -1;
  heading.dataset.columnHeading = "s-done";
  heading.textContent = "Done";
  document.body.append(heading);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Snackbar />));
});

afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const region = () => host.querySelector('[role="status"]') as HTMLElement;
const box = () => host.querySelector("[data-snackbar]") as HTMLElement | null;
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name) as HTMLButtonElement | undefined;

test("snackbar stays 10 s, pauses while hovered or focused, and returns focus to the column heading", () => {
  expect(SNACKBAR_MS).toBe(10_000);
  const run = vi.fn();
  // The live region is there before anything is shown, so the text is announced.
  expect(region()).not.toBeNull();
  expect(region().textContent).toBe("");

  act(() => showSnackbar({ text: "TK-7 diarsipkan.", action: { label: "Urungkan", run }, statusId: "s-done" }));
  expect(region().textContent).toContain("TK-7 diarsipkan.");
  expect(button("Urungkan")).toBeDefined();

  // 10 s in all.
  act(() => vi.advanceTimersByTime(9_000));
  expect(box()).not.toBeNull();

  // Hovered: the clock stops.
  act(() => {
    box()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => vi.advanceTimersByTime(60_000));
  expect(box()).not.toBeNull();
  act(() => {
    box()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => vi.advanceTimersByTime(999));
  expect(box()).not.toBeNull();

  // Focused (keyboard on Urungkan): stopped again, with the last millisecond left.
  act(() => button("Urungkan")!.focus());
  act(() => vi.advanceTimersByTime(60_000));
  expect(box()).not.toBeNull();
  // Focus leaves to nowhere (the page); the clock runs out and focus lands on the column heading.
  act(() => (document.activeElement as HTMLElement).blur());
  act(() => vi.advanceTimersByTime(2));
  expect(box()).toBeNull();
  expect(region().textContent).toBe("");
  expect(document.activeElement).toBe(heading);
  expect(run).not.toHaveBeenCalled();

  // Urungkan runs the action, closes the snackbar and also gives focus to the heading.
  heading.blur();
  act(() => showSnackbar({ text: "TK-8 diarsipkan.", action: { label: "Urungkan", run }, statusId: "s-done" }));
  act(() => button("Urungkan")!.focus());
  act(() => button("Urungkan")!.click());
  expect(run).toHaveBeenCalledTimes(1);
  expect(box()).toBeNull();
  expect(document.activeElement).toBe(heading);

  // Focus elsewhere on the page is left alone when the snackbar times out.
  const other = document.createElement("input");
  document.body.append(other);
  act(() => showSnackbar({ text: "TK-9 diarsipkan.", statusId: "s-done" }));
  act(() => other.focus());
  act(() => vi.advanceTimersByTime(SNACKBAR_MS + 1));
  expect(box()).toBeNull();
  expect(document.activeElement).toBe(other);
});

test("a new snackbar replaces the shown one and starts its own 10 s; Tutup closes it", () => {
  act(() => showSnackbar({ text: "Satu" }));
  act(() => vi.advanceTimersByTime(8_000));
  act(() => showSnackbar({ text: "Dua" }));
  expect(region().textContent).toContain("Dua");
  expect(region().textContent).not.toContain("Satu");
  act(() => vi.advanceTimersByTime(8_000));
  expect(box()).not.toBeNull();
  act(() => button("Tutup")!.click());
  expect(box()).toBeNull();
});

test("only the text is announced; without the column heading focus goes to the fallback, then the main region; a dismissed hover pauses nothing", () => {
  act(() => showSnackbar({ text: "TK-3 dipulihkan.", action: { label: "Urungkan", run: () => {} }, statusId: "s-gone" }));
  // The live region holds the text alone; the buttons sit beside it.
  expect(region().textContent).toBe("TK-3 dipulihkan.");
  expect(region().querySelector("button")).toBeNull();

  const search = document.createElement("input");
  search.dataset.archiveSearch = "";
  document.body.append(search);
  act(() => button("Tutup")!.click());

  // No heading for this column: the fallback selector.
  act(() => showSnackbar({ text: "A", statusId: "s-gone", focusFallback: "[data-archive-search]" }));
  act(() => button("Tutup")!.focus());
  act(() => button("Tutup")!.click());
  expect(document.activeElement).toBe(search);
  search.remove();

  // Neither: the main region.
  const main = document.createElement("main");
  document.body.append(main);
  act(() => showSnackbar({ text: "B", statusId: "s-gone" }));
  act(() => button("Tutup")!.focus());
  act(() => button("Tutup")!.click());
  expect(document.activeElement).toBe(main);
  // Focusable only while it holds focus.
  act(() => main.blur());
  expect(main.hasAttribute("tabindex")).toBe(false);

  // Hovered, then dismissed from outside: the next snackbar's clock runs.
  act(() => showSnackbar({ text: "C" }));
  act(() => {
    box()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => dismissSnackbar());
  act(() => showSnackbar({ text: "D" }));
  act(() => vi.advanceTimersByTime(SNACKBAR_MS + 1));
  expect(box()).toBeNull();
});

// --- T31 fix round 1 (from the T30 re-review)
test("a snackbar that replaces one under the pointer or the focus is paused too", () => {
  act(() => showSnackbar({ text: "TK-1 diarsipkan." }));
  act(() => {
    box()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => showSnackbar({ text: "TK-2 diarsipkan." }));
  act(() => vi.advanceTimersByTime(SNACKBAR_MS * 3));
  expect(region().textContent).toContain("TK-2 diarsipkan.");
  act(() => {
    box()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  });

  act(() => showSnackbar({ text: "TK-3 diarsipkan.", action: { label: "Urungkan", run: () => {} } }));
  act(() => button("Urungkan")!.focus());
  act(() => showSnackbar({ text: "TK-4 diarsipkan.", action: { label: "Urungkan", run: () => {} } }));
  act(() => vi.advanceTimersByTime(SNACKBAR_MS * 3));
  expect(region().textContent).toContain("TK-4 diarsipkan.");
});

// --- Fase 2 fix wave (web I2 and the replaced-focus finding)
test("a focused Urungkan replaced by a snackbar without one leaves the new snackbar's clock running", () => {
  act(() => showSnackbar({ text: "TK-1 diarsipkan.", action: { label: "Urungkan", run: () => {} } }));
  act(() => button("Urungkan")!.focus());
  // The button goes with the old snackbar: focus is nowhere, so nothing holds the new one.
  act(() => showSnackbar({ text: "Gagal mengarsipkan TK-2." }));
  expect(button("Urungkan")).toBeUndefined();
  act(() => vi.advanceTimersByTime(SNACKBAR_MS + 1));
  expect(box()).toBeNull();
});

/** A primary-button click: Radix dialogs defer the outside dismissal from pointerdown to the click. */
async function press(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    vi.advanceTimersByTime(1);
    await Promise.resolve();
  });
}

test("with a task sheet open the snackbar renders inside it: announced, and clicking it keeps the sheet open (I2)", async () => {
  const onOpenChange = vi.fn();
  const sheetRoot = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    sheetRoot.render(
      <Dialog open onOpenChange={onOpenChange} title="TK-5 Permintaan" variant="sheet" data-item-panel="">
        <p>isi</p>
        <SnackbarHost />
      </Dialog>,
    ),
  );
  act(() => vi.runAllTimers()); // Radix hides the rest of the page and arms its outside listeners on the next tick
  const sheet = document.querySelector('[role="dialog"]') as HTMLElement;

  act(() => showSnackbar({ text: "TK-5 dibuka lagi." }));
  const status = [...document.querySelectorAll('[role="status"]')].find((s) => s.textContent === "TK-5 dibuka lagi.") as HTMLElement;
  // Inside the sheet: not under the aria-hidden the modal puts on the rest of the page.
  expect(status).toBeDefined();
  expect(sheet.contains(status)).toBe(true);
  expect(status.closest("[aria-hidden=true]")).toBeNull();
  // Nothing left in the shell's copy.
  expect(region()).toBeNull();

  const close = [...sheet.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Tutup" && b.closest("[data-snackbar]")) as HTMLButtonElement;
  await press(close);
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(sheet.querySelector("[data-snackbar]")).toBeNull();

  // The sheet closes: the snackbar is back in the shell, its live region in place before the next text.
  act(() => sheetRoot.unmount());
  expect(region()).not.toBeNull();
  act(() => vi.advanceTimersByTime(20)); // the next frame
  act(() => showSnackbar({ text: "TK-6 ditolak." }));
  expect(region().textContent).toBe("TK-6 ditolak.");
});

test("a click on a snackbar outside an open dialog does not close it", async () => {
  const onOpenChange = vi.fn();
  const dlgRoot = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    dlgRoot.render(
      <Dialog open onOpenChange={onOpenChange} title="Hapus?">
        <p>isi</p>
      </Dialog>,
    ),
  );
  act(() => vi.runAllTimers());
  act(() => showSnackbar({ text: "TK-1 diarsipkan." }));
  await press(button("Tutup")!);
  expect(onOpenChange).not.toHaveBeenCalled();
  act(() => dlgRoot.unmount());
});

// --- Fix wave round 2
test("a snackbar closed inside a sheet gives focus to the panel heading, not to the page behind the modal", async () => {
  const sheetRoot = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    sheetRoot.render(
      <Dialog open onOpenChange={() => {}} title="TK-5 Permintaan" variant="sheet" data-item-panel="">
        <h2 tabIndex={-1} data-panel-heading>
          TK-5
        </h2>
        <SnackbarHost />
      </Dialog>,
    ),
  );
  act(() => vi.runAllTimers());
  act(() => showSnackbar({ text: "TK-5 dibuka lagi.", statusId: "s-done" }));
  const sheet = document.querySelector('[role="dialog"]') as HTMLElement;
  const close = [...sheet.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Tutup" && b.closest("[data-snackbar]")) as HTMLButtonElement;
  act(() => close.focus());
  act(() => close.click());
  // Not the board's column heading (aria-hidden behind the modal): the open panel's heading.
  expect(document.activeElement).toBe(sheet.querySelector("[data-panel-heading]"));
  act(() => sheetRoot.unmount());
});

test("in a sheet the snackbar takes the sheet's own width class (one constant with Dialog), and toastBottom lifts a second toast above it", () => {
  const sheetRoot = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    sheetRoot.render(
      <Dialog open onOpenChange={() => {}} title="TK-5" variant="sheet" data-item-panel="">
        <SnackbarHost />
      </Dialog>,
    ),
  );
  act(() => vi.runAllTimers());
  act(() => showSnackbar({ text: "TK-5 dibuka lagi." }));
  const sheet = document.querySelector('[role="dialog"]') as HTMLElement;
  const container = sheet.querySelector("[data-snackbar]")!.parentElement as HTMLElement;
  for (const c of SHEET_WIDTH.split(" ")) {
    expect(sheet.classList.contains(c)).toBe(true);
    expect(container.classList.contains(c)).toBe(true);
  }
  act(() => sheetRoot.unmount());
  // Above a shown snackbar every bottom offset is higher (phone, md, and over the sheet's intake bar).
  expect(toastBottom(false)).not.toBe(toastBottom(true));
  expect(toastBottom(true).split(" ")).toHaveLength(toastBottom(false).split(" ").length);
});

test("a sticky one stays until its action: no clock, no close button, and it comes back after another", () => {
  const run = vi.fn();
  act(() => showSnackbar({ text: "Ketikan Anda tidak bisa disimpan.", action: { label: "Salin isi", run }, sticky: true }));
  act(() => vi.advanceTimersByTime(SNACKBAR_MS * 3));
  expect(document.body.textContent).toContain("Ketikan Anda tidak bisa disimpan.");
  expect(document.querySelector('[aria-label="Tutup"]')).toBeNull();
  act(() => showSnackbar({ text: "Task dipindah." }));
  expect(document.body.textContent).not.toContain("Ketikan Anda");
  act(() => vi.advanceTimersByTime(SNACKBAR_MS + 1));
  expect(document.body.textContent).toContain("Ketikan Anda tidak bisa disimpan.");
  act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Salin isi")!.click());
  expect(run).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("Ketikan Anda");
});
