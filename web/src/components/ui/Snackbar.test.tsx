import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, showSnackbar, SNACKBAR_MS } from "@/lib/snackbar";
import { Snackbar } from "./Snackbar";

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
