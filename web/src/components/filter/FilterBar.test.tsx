import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyFilterUpdate, EMPTY_FILTER, type FilterSpecV1, type FilterUpdate } from "@/lib/filter";
import type { Label } from "@/lib/types";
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

/**
 * Stands in for the page's URL: each update applies to the filter last written
 * (as setFilter does with window.location), and nothing re-renders the bar, so
 * a test controls when the "URL echo" reaches it.
 */
function fakeUrl(start: FilterSpecV1 = EMPTY_FILTER) {
  const url = { spec: start };
  const onChange = vi.fn((u: FilterUpdate) => {
    url.spec = applyFilterUpdate(url.spec, u);
  });
  return { url, onChange };
}

const LABELS: Label[] = [
  { id: "lab-1", project_id: "p", name: "Alfa", color: "#f00" },
  { id: "lab-2", project_id: "p", name: "Beta", color: "#0f0" },
];

function render(spec: FilterSpecV1, shown: number, onChange: (u: FilterUpdate) => void = fakeUrl(spec).onChange) {
  act(() => root.render(<FilterBar spec={spec} onChange={onChange} members={[]} labels={LABELS} meId="me-id" shown={shown} total={340} />));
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
  const { url, onChange } = fakeUrl(withQ("login"));
  render(withQ("login"), 3, onChange);
  expect(search().value).toBe("login");
  const clear = [...host.querySelectorAll("button")].find((b) => b.textContent === "Hapus filter")!;
  act(() => clear.click());
  expect(url.spec).toEqual(EMPTY_FILTER);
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
  const { url, onChange } = fakeUrl();
  render(EMPTY_FILTER, 340, onChange);
  type("a");
  type("ab");
  expect(url.spec).toEqual(withQ("ab"));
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

/** Opens a filter dropdown (Radix opens on pointerdown) and returns its row named `name`. */
async function menuItem(trigger: string, name: string) {
  const button = host.querySelector<HTMLButtonElement>(`button[aria-label^="${trigger}"]`)!;
  if (button.getAttribute("data-state") !== "open") {
    await act(async () => {
      button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      await Promise.resolve();
    });
  }
  return [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((el) => el.textContent?.includes(name))!;
}

test("FilterBar: picking a dropdown value while the URL lags keeps the typed text", async () => {
  const { url, onChange } = fakeUrl();
  render(EMPTY_FILTER, 340, onChange);
  for (const v of ["a", "ab", "abc"]) type(v);
  render(withQ("a"), 50, onChange); // the URL is two keystrokes behind
  expect(search().value).toBe("abc");
  const bug = await menuItem("Tipe", "Bug");
  expect(bug).toBeDefined();
  act(() => bug.click());
  expect(url.spec).toEqual({ v: 1, filters: { ...EMPTY_FILTER.filters, type: ["bug"], q: "abc" } });
  // Clear from the bar itself: the draft and the URL both go empty.
  const clear = [...host.querySelectorAll("button")].find((b) => b.textContent === "Hapus filter")!;
  act(() => clear.click());
  expect(url.spec).toEqual(EMPTY_FILTER);
  expect(search().value).toBe("");
});

test("FilterBar: a label ticked and text typed before the URL reaches the bar both survive (P1 race)", async () => {
  const start: FilterSpecV1 = { v: 1, filters: { ...EMPTY_FILTER.filters, assignee_ids: ["me"] } };
  const { url, onChange } = fakeUrl(start);
  render(start, 340, onChange);
  // Two ticks and a keystroke; the bar keeps rendering `start` throughout (the echo is late).
  const alfa = await menuItem("Label", "Alfa");
  act(() => alfa.click());
  const beta = await menuItem("Label", "Beta");
  act(() => beta.click());
  type("alpha");
  expect(url.spec).toEqual({ v: 1, filters: { ...EMPTY_FILTER.filters, assignee_ids: ["me"], label_ids: ["lab-1", "lab-2"], q: "alpha" } });
  // Unticking before the echo removes only that value.
  const alfaAgain = await menuItem("Label", "Alfa");
  render(url.spec, 3, onChange); // the echo arrives: the row shows ticked
  expect(alfaAgain.getAttribute("aria-checked")).toBe("true");
  act(() => alfaAgain.click());
  expect(url.spec.filters.label_ids).toEqual(["lab-2"]);
  expect(url.spec.filters.q).toBe("alpha");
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
