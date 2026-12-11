import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EMPTY_FILTER, type FilterSpecV1 } from "@/lib/filter";
import { PhoneFilterBar } from "./FilterSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const spec = (filters: Partial<FilterSpecV1["filters"]>): FilterSpecV1 => ({ v: 1, filters: { ...EMPTY_FILTER.filters, ...filters } });

function render(s: FilterSpecV1, onChange = vi.fn(), shown = 12) {
  act(() => root.render(<PhoneFilterBar spec={s} onChange={onChange} members={[]} labels={[]} meId="me-id" shown={shown} />));
  return onChange;
}

const filterButton = () => host.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
/** The sheet is portalled to the body. */
const box = (name: string) =>
  [...document.querySelectorAll<HTMLLabelElement>("[role='dialog'] label")].find((l) => l.textContent?.trim().endsWith(name))!.querySelector("input")!;
const footerButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((b) => b.textContent === text);

test("PhoneFilterBar: 'Filter · N' counts the active fields, the badge hides at 0", () => {
  render(EMPTY_FILTER);
  expect(filterButton().textContent).toBe("Filter");
  render(spec({ assignee_ids: ["me"], type: ["bug", "task"] }));
  expect(filterButton().textContent).toBe("Filter · 2");
  // The "·" is not read out: the name says the count in words and still starts with the visible "Filter".
  expect(filterButton().getAttribute("aria-label")).toBe("Filter, 2 aktif");
  render(EMPTY_FILTER);
  expect(filterButton().getAttribute("aria-label")).toBe("Filter");
});

test("FilterSheet: a tick applies at once, stays ticked until the URL answers, and a second quick tick keeps the first", () => {
  const onChange = render(spec({ q: "login" }));
  act(() => filterButton().click());
  expect(footerButton("Lihat 12 task")).toBeDefined();

  act(() => box("Saya").click());
  expect(onChange).toHaveBeenLastCalledWith(spec({ q: "login", assignee_ids: ["me"] }));
  expect(box("Saya").checked).toBe(true); // the URL has not answered yet

  act(() => box("Bug").click());
  expect(onChange).toHaveBeenLastCalledWith(spec({ q: "login", assignee_ids: ["me"], type: ["bug"] }));
  expect(box("Saya").checked).toBe(true);
  expect(box("Bug").checked).toBe(true);

  // A late echo of the first tick does not untick the second.
  render(spec({ q: "login", assignee_ids: ["me"] }), onChange, 3);
  expect(box("Bug").checked).toBe(true);
  render(spec({ q: "login", assignee_ids: ["me"], type: ["bug"] }), onChange, 1);
  expect(box("Bug").checked).toBe(true);
  expect(footerButton("Lihat 1 task")).toBeDefined();

  // Hapus filter clears every field, the search text too; "Lihat N task" closes the sheet.
  act(() => footerButton("Hapus filter")!.click());
  expect(onChange).toHaveBeenLastCalledWith(EMPTY_FILTER);
  expect(document.activeElement?.textContent).toMatch(/^Lihat \d+ task$/); // not lost on the now disabled button
  render(EMPTY_FILTER, onChange, 40);
  expect(box("Saya").checked).toBe(false);
  act(() => footerButton("Lihat 40 task")!.click());
  expect(document.querySelector("[role='dialog']")).toBeNull();
});

test("FilterSheet: Hapus filter is disabled with nothing to clear; closing gives the focus back to the Filter button", async () => {
  render(EMPTY_FILTER);
  act(() => filterButton().click());
  expect(footerButton("Hapus filter")!.disabled).toBe(true);
  act(() => box("Saya").click());
  expect(footerButton("Hapus filter")!.disabled).toBe(false);

  act(() => footerButton("Lihat 12 task")!.click());
  expect(document.querySelector("[role='dialog']")).toBeNull();
  await act(() => new Promise((r) => setTimeout(r, 0))); // Radix moves the focus on unmount, a tick later
  expect(document.activeElement).toBe(filterButton());
});
