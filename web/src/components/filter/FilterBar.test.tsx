import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EMPTY_FILTER, type FilterSpecV1 } from "@/lib/filter";
import { COUNT_ANNOUNCE_MS, FilterBar } from "./FilterBar";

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
