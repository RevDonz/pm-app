import * as Menu from "@radix-ui/react-dropdown-menu";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyFilterUpdate, EMPTY_FILTER, type FilterSpecV1, type FilterUpdate } from "@/lib/filter";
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

/** Stands in for the page's URL: each update applies to the filter last written; nothing re-renders the bar. */
function fakeUrl(start: FilterSpecV1 = EMPTY_FILTER) {
  const url = { spec: start };
  const onChange = vi.fn((u: FilterUpdate) => {
    url.spec = applyFilterUpdate(url.spec, u);
  });
  return { url, onChange };
}

function render(s: FilterSpecV1, onChange: (u: FilterUpdate) => void = fakeUrl(s).onChange, shown = 12) {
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
  const { url, onChange } = fakeUrl(spec({ q: "login" }));
  render(spec({ q: "login" }), onChange);
  act(() => filterButton().click());
  expect(footerButton("Lihat 12 task")).toBeDefined();

  act(() => box("Saya").click());
  expect(url.spec).toEqual(spec({ q: "login", assignee_ids: ["me"] }));
  expect(box("Saya").checked).toBe(true); // the URL has not answered yet

  act(() => box("Bug").click());
  expect(url.spec).toEqual(spec({ q: "login", assignee_ids: ["me"], type: ["bug"] }));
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
  expect(url.spec).toEqual(EMPTY_FILTER);
  expect(document.activeElement?.textContent).toMatch(/^Lihat \d+ task$/); // not lost on the now disabled button
  render(EMPTY_FILTER, onChange, 1040);
  expect(box("Saya").checked).toBe(false);
  act(() => footerButton("Lihat 1.040 task")!.click());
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

/** Types into the controlled search box the way a user would. */
function type(value: string) {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Cari task"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("PhoneFilterBar: a box ticked in the sheet and text typed right after, before the URL reaches the bar, both survive (P1 race)", () => {
  const { url, onChange } = fakeUrl();
  render(EMPTY_FILTER, onChange);
  act(() => filterButton().click());
  act(() => box("Saya").click());
  act(() => box("Bug").click());
  act(() => footerButton("Lihat 12 task")!.click());
  // The bar still renders the empty filter (the echo is late) when the search box gets a keystroke.
  type("alpha");
  expect(url.spec).toEqual(spec({ assignee_ids: ["me"], type: ["bug"], q: "alpha" }));

  // The other way round: text typed, then the sheet ticks a box before the echo of the text arrives.
  act(() => filterButton().click());
  act(() => box("Fitur").click());
  expect(url.spec).toEqual(spec({ assignee_ids: ["me"], type: ["bug", "feature"], q: "alpha" }));
});

test("FilterSheet: an outside change while ticks are pending (Hapus filter from the page) shows the URL at once", () => {
  const { onChange } = fakeUrl();
  render(EMPTY_FILTER, onChange);
  act(() => filterButton().click());
  act(() => box("Saya").click());
  expect(box("Saya").checked).toBe(true);
  // Not an echo of the tick: another filter arrives (back/forward, a cleared filter).
  render(spec({ type: ["bug"] }), onChange);
  expect(box("Saya").checked).toBe(false);
  expect(box("Bug").checked).toBe(true);
});

test("FilterSheet: echoes in another order inside a field still end the pending ticks", () => {
  const { onChange } = fakeUrl(spec({ type: ["feature"] }));
  render(spec({ type: ["feature"] }), onChange);
  act(() => filterButton().click());
  act(() => box("Bug").click());
  // The URL lists the same values in another order: the same filter, so the boxes follow the URL again.
  render(spec({ type: ["bug", "feature"] }), onChange);
  render(spec({ type: [] }), onChange);
  expect(box("Bug").checked).toBe(false);
  expect(box("Fitur").checked).toBe(false);
});

test("FilterSheet (Fase 2): every field, and an id that no longer exists as a removable chip", () => {
  const start = spec({ label_ids: ["lab-gone"], cycle_ids: ["cy-gone", "current"] });
  const { url, onChange } = fakeUrl(start);
  act(() =>
    root.render(
      <PhoneFilterBar
        spec={start}
        onChange={onChange}
        members={[]}
        labels={[]}
        meId="me-id"
        shown={2}
        fase2
        statuses={[]}
        cycles={[]}
        modules={[]}
        today="2026-12-16"
      />,
    ),
  );
  act(() => filterButton().click());
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  expect([...dialog.querySelectorAll("legend")].map((l) => l.textContent)).toEqual([
    "Penerima tugas",
    "Label",
    "Tipe",
    "Prioritas",
    "Siklus",
    "Status",
    "Modul",
    "Tenggat",
    "Tanggal mulai",
    "Pemohon",
  ]);
  const chips = [...dialog.querySelectorAll('ul[aria-label="Filter yang tidak berlaku lagi"] li')].map((li) => li.textContent);
  expect(chips).toEqual(["Label terhapus", "Siklus terhapus"]);
  act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Hapus filter Label terhapus"]')!.click());
  expect(url.spec.filters.label_ids).toEqual([]);
  expect(url.spec.filters.cycle_ids).toEqual(["cy-gone", "current"]);
  expect(box("Siklus berjalan").checked).toBe(true);
});


test("FilterSheet: a status category from a link or a saved view shows as a removable chip", () => {
  const start = spec({ categories: ["done", "cancelled"] });
  const { url, onChange } = fakeUrl(start);
  act(() => root.render(<PhoneFilterBar spec={start} onChange={onChange} members={[]} labels={[]} meId="me-id" shown={2} fase2 today="2026-12-16" />));
  expect(filterButton().getAttribute("aria-label")).toBe("Filter, 1 aktif");
  act(() => filterButton().click());
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  expect(dialog.textContent).toContain("Kategori status");
  expect([...dialog.querySelectorAll('ul[aria-label="Kategori status"] li')].map((li) => li.textContent)).toEqual(["Kategori: Selesai", "Kategori: Dibatalkan"]);
  act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Hapus filter Kategori: Selesai"]')!.click());
  expect(url.spec.filters.categories).toEqual(["cancelled"]);
});

test("PhoneFilterBar `more`: a 44 px '⋯' button before the switcher opens the menu 'Lainnya'; no button without items (R28)", async () => {
  const draw = (more?: ReactNode) =>
    act(() => root.render(<PhoneFilterBar spec={EMPTY_FILTER} onChange={() => {}} members={[]} labels={[]} meId="me-id" shown={1} trailing={<nav>Tata letak</nav>} more={more} />));
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Lainnya"]');
  draw();
  expect(button()).toBeNull();
  const onSelect = vi.fn();
  draw(<Menu.Item onSelect={onSelect}>Kolom…</Menu.Item>);
  expect(button()!.className).toContain("size-11");
  expect(button()!.nextElementSibling?.textContent).toBe("Tata letak");
  await act(async () => {
    button()!.focus();
    button()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const menu = document.querySelector('[role="menu"]')!;
  expect(menu.getAttribute("aria-label")).toBe("Lainnya");
  expect(menu.hasAttribute("aria-labelledby")).toBe(false);
  await act(async () => (menu.querySelector('[role="menuitem"]') as HTMLElement).click());
  expect(onSelect).toHaveBeenCalledTimes(1);
});
