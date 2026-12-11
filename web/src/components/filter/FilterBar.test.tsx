import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EMPTY_FILTER, type FilterSpecV1 } from "@/lib/filter";
import { COUNT_ANNOUNCE_MS, FilterBar, NoFilterMatches } from "./FilterBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const withQ = (q: string): FilterSpecV1 => ({ v: 1, filters: { ...EMPTY_FILTER.filters, q } });

function render(spec: FilterSpecV1, shown: number, onChange = vi.fn()) {
  act(() => root.render(<FilterBar spec={spec} onChange={onChange} members={[]} labels={[]} meId="me-id" shown={shown} total={340} />));
  return onChange;
}

const status = () => host.querySelector('[role="status"]')!.textContent;
const search = () => host.querySelector<HTMLInputElement>('input[aria-label="Cari task"]')!;

test("FilterBar: the count is shown at once and read out 500 ms after the filter settles, not on load", () => {
  render(EMPTY_FILTER, 340);
  expect(host.textContent).toContain("Menampilkan 340 dari 340 task");
  act(() => vi.advanceTimersByTime(COUNT_ANNOUNCE_MS * 2));
  expect(status()).toBe("");

  render(withQ("l"), 40);
  act(() => vi.advanceTimersByTime(300));
  render(withQ("lo"), 12);
  expect(host.textContent).toContain("Menampilkan 12 dari 340 task");
  act(() => vi.advanceTimersByTime(COUNT_ANNOUNCE_MS - 1));
  expect(status()).toBe("");
  act(() => vi.advanceTimersByTime(1));
  expect(status()).toBe("Menampilkan 12 dari 340 task");
});

test("FilterBar: Hapus filter clears everything; a cleared URL empties the search box", () => {
  const onChange = render(withQ("login"), 3);
  expect(search().value).toBe("login");
  const clear = [...host.querySelectorAll("button")].find((b) => b.textContent === "Hapus filter")!;
  act(() => clear.click());
  expect(onChange).toHaveBeenCalledWith(EMPTY_FILTER);
  // The page writes the URL; the bar follows it.
  render(EMPTY_FILTER, 340, onChange);
  expect(search().value).toBe("");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Hapus filter")).toBe(false);
});

/** Types into the controlled search box the way a user would. */
function type(value: string) {
  const input = search();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("FilterBar: a lagging URL echo of an earlier keystroke does not overwrite what was typed", () => {
  const onChange = render(EMPTY_FILTER, 340);
  type("a");
  type("ab");
  expect(onChange).toHaveBeenLastCalledWith(withQ("ab"));
  // The URL catches up one keystroke late: "a", then "ab".
  render(withQ("a"), 50, onChange);
  expect(search().value).toBe("ab");
  render(withQ("ab"), 20, onChange);
  expect(search().value).toBe("ab");
  // A genuinely external change (back/forward, Hapus filter elsewhere) still wins.
  render(withQ("zzz"), 1, onChange);
  expect(search().value).toBe("zzz");
  render(EMPTY_FILTER, 340, onChange);
  expect(search().value).toBe("");
});

test("FilterBar: picking a dropdown value while the URL lags keeps the typed text", async () => {
  const onChange = render(EMPTY_FILTER, 340);
  for (const v of ["a", "ab", "abc"]) type(v);
  render(withQ("a"), 50, onChange); // the URL is two keystrokes behind
  expect(search().value).toBe("abc");
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Tipe"]')!;
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    await Promise.resolve();
  });
  const bug = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find((el) => el.textContent?.includes("Bug")) as HTMLElement;
  expect(bug).toBeDefined();
  act(() => bug.click());
  expect(onChange).toHaveBeenLastCalledWith({ v: 1, filters: { ...EMPTY_FILTER.filters, type: ["bug"], q: "abc" } });
  // Clear from the bar itself: the draft and the URL both go empty.
  const clear = [...host.querySelectorAll("button")].find((b) => b.textContent === "Hapus filter")!;
  act(() => clear.click());
  expect(onChange).toHaveBeenLastCalledWith(EMPTY_FILTER);
  expect(search().value).toBe("");
});

test("FilterBar: short trigger label, full accessible name", () => {
  render({ v: 1, filters: { ...EMPTY_FILTER.filters, assignee_ids: ["me"] } }, 3);
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="Penerima tugas"]')!;
  expect(trigger.getAttribute("aria-label")).toBe("Penerima tugas, 1 dipilih");
  expect(trigger.textContent).toContain("Penerima");
  expect(trigger.textContent).not.toContain("Penerima tugas");
});

test("NoFilterMatches: its button is told apart from the toolbar's and it suggests what to do", () => {
  const onClear = vi.fn();
  act(() => root.render(<NoFilterMatches onClear={onClear} />));
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
  expect(host.textContent).toContain("Coba ubah atau hapus sebagian filter.");
  const btn = host.querySelector("button")!;
  // Label in name (WCAG 2.5.3): the visible text is the whole name, and it differs from the toolbar's "Hapus filter".
  expect(btn.textContent).toBe("Hapus semua filter");
  expect(btn.hasAttribute("aria-label")).toBe(false);
  act(() => btn.click());
  expect(onClear).toHaveBeenCalled();
});
