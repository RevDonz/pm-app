import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyFilterUpdate, EMPTY_FILTER, type FilterSpecV1, type FilterUpdate } from "@/lib/filter";
import type { Cycle, Label, Module, Status } from "@/lib/types";
import { COUNT_ANNOUNCE_MS, FilterBar, NoFilterMatches } from "./FilterBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
/** The window is ≥ 1280 px (inline menus) unless a test says otherwise. */
let wide = true;
beforeEach(() => {
  wide = true;
  window.matchMedia = ((q: string) => ({
    matches: q === "(min-width: 1280px)" ? wide : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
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

// --- T31 fix round 1: the Intake page names its rows "permintaan".
test("FilterBar: noun names the rows in the count and the labels; an unknown total leaves out 'dari'", () => {
  const draw = (total: number | null) =>
    act(() => root.render(<FilterBar spec={EMPTY_FILTER} onChange={() => {}} members={[]} labels={LABELS} meId="me-id" shown={4} total={total} noun="permintaan" />));
  draw(9);
  expect(host.textContent).toContain("Menampilkan 4 dari 9 permintaan");
  expect(host.querySelector('[role="search"]')?.getAttribute("aria-label")).toBe("Filter permintaan");
  expect(host.querySelector('input[aria-label="Cari permintaan"]')).not.toBeNull();
  draw(null);
  expect(host.textContent).toContain("Menampilkan 4 permintaan");
  expect(host.textContent).not.toContain("dari");
});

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
  // Once the echo arrives, unticking removes only that value.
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

test("FilterMenu: a fast second click on the same row, before the URL answers, unticks it", async () => {
  const { url, onChange } = fakeUrl();
  render(EMPTY_FILTER, 340, onChange);
  const bug = await menuItem("Tipe", "Bug");
  act(() => bug.click());
  expect(url.spec.filters.type).toEqual(["bug"]);
  expect(bug.getAttribute("aria-checked")).toBe("true"); // shown ticked though the bar still renders the empty filter
  act(() => bug.click()); // the echo has not arrived
  expect(url.spec.filters.type).toEqual([]);
  expect(bug.getAttribute("aria-checked")).toBe("false");
  // The late echoes ("bug", then none) do not flip the row.
  render({ v: 1, filters: { ...EMPTY_FILTER.filters, type: ["bug"] } }, 10, onChange);
  expect(bug.getAttribute("aria-checked")).toBe("false");
  render(EMPTY_FILTER, 340, onChange);
  expect(bug.getAttribute("aria-checked")).toBe("false");
});

const STATUSES: Status[] = [
  { id: "st-1", name: "To Do", category: "unstarted", position: 1, color: "#888" },
  { id: "st-2", name: "Done", category: "done", position: 2, color: "#888" },
];
const CYCLES: Cycle[] = [
  { id: "cy-1", project_id: "p", name: "Sprint 12", goal: null, start_date: "2026-12-14", end_date: "2026-12-27", version: 1, created_at: "" },
];
const MODULES: Module[] = [
  { id: "mo-1", project_id: "p", name: "Pembayaran", description: null, lead_user_id: null, start_date: null, target_date: null, version: 1, created_at: "" },
];

function renderFase2(spec: FilterSpecV1, onChange: (u: FilterUpdate) => void) {
  act(() =>
    root.render(
      <FilterBar
        spec={spec}
        onChange={onChange}
        members={[]}
        labels={LABELS}
        meId="me-id"
        shown={3}
        total={340}
        fase2
        statuses={STATUSES}
        cycles={CYCLES}
        modules={MODULES}
        today="2026-12-16"
      />,
    ),
  );
}

const chipTexts = () => [...host.querySelectorAll('ul[aria-label="Filter aktif"] li')].map((li) => li.textContent);
const removeButton = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Hapus filter ${label}"]`)!;

test("FilterBar ≥ 1280: Siklus inline, the rest under '+ Filter'; chips show those fields and deleted ids, and remove them", async () => {
  const start: FilterSpecV1 = {
    v: 1,
    filters: { ...EMPTY_FILTER.filters, label_ids: ["lab-1", "lab-gone"], type: ["bug"], status_ids: ["st-2"], cycle_ids: ["current"], due: { preset: "overdue" } },
  };
  const { url, onChange } = fakeUrl(start);
  renderFase2(start, onChange);
  for (const name of ["Penerima tugas", "Label, 2 dipilih", "Tipe, 1 dipilih", "Prioritas", "Siklus, 1 dipilih", "Filter lainnya, 2 aktif"]) {
    expect(host.querySelector(`button[aria-label="${name}"]`), name).not.toBeNull();
  }
  // Inline fields have no chip, except an id that no longer exists.
  expect(chipTexts()).toEqual(["Label terhapus", "Status: Done", "Tenggat: Terlambat"]);
  act(() => removeButton("Label terhapus").click());
  expect(url.spec.filters.label_ids).toEqual(["lab-1"]);
  expect(chipTexts()).toEqual(["Status: Done", "Tenggat: Terlambat"]); // at once, before the URL answers

  // Siklus: the running cycle, the cycles, Tanpa siklus.
  const sprint = await menuItem("Siklus", "Sprint 12");
  expect([...document.querySelectorAll('[role="menuitemcheckbox"]')].map((el) => el.textContent)).toEqual(["Siklus berjalan", "Sprint 12berjalan", "Tanpa siklus"]);
  act(() => sprint.click());
  expect(url.spec.filters.cycle_ids).toEqual(["current", "cy-1"]);
});

test("FilterBar ≥ 1280: '+ Filter' opens Status, Modul, Tenggat, Tanggal mulai and Pemohon", async () => {
  const { url, onChange } = fakeUrl();
  renderFase2(EMPTY_FILTER, onChange);
  const more = host.querySelector<HTMLButtonElement>('button[aria-label="Filter lainnya"]')!;
  expect(more.textContent).toBe("Filter");
  await act(async () => more.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect([...dialog.querySelectorAll("legend")].map((l) => l.textContent)).toEqual(["Status", "Modul", "Tenggat", "Tanggal mulai", "Pemohon"]);
  const box = (text: string) => [...dialog.querySelectorAll("label")].find((l) => l.textContent?.trim() === text)!.querySelector("input")!;
  act(() => box("Tanpa modul").click());
  act(() => box("Terlambat").click());
  act(() => box("Ada pemohon").click());
  expect(url.spec.filters).toMatchObject({ module_ids: ["none"], due: { preset: "overdue" }, requester: "with" });
  act(() => box("Semua").click()); // the first "Semua" is Tenggat's
  expect(url.spec.filters).not.toHaveProperty("due");
});

test("FilterBar 768–1279: one 'Filter · N' button opens every field; active filters are removable chips", async () => {
  wide = false;
  const start: FilterSpecV1 = { v: 1, filters: { ...EMPTY_FILTER.filters, assignee_ids: ["me"], cycle_ids: ["current"], q: "login" } };
  const { url, onChange } = fakeUrl(start);
  renderFase2(start, onChange);
  // No inline menus at this width.
  expect(host.querySelector('button[aria-label^="Penerima tugas"]')).toBeNull();
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Filter, 3 aktif"]')!;
  expect(button.textContent).toBe("Filter · 3");
  expect(chipTexts()).toEqual(["Penerima: Saya", "Siklus berjalan"]); // the search text has its own box
  // One wrapping row: the chips sit before the count, which ends the row (the toolbar never takes a third line).
  const bar = host.querySelector('[role="search"] > div:first-child')!;
  expect(bar.querySelector('ul[aria-label="Filter aktif"]')).not.toBeNull();
  expect(bar.querySelector('[data-testid="filter-count"]')?.className).toContain("order-last");
  expect(bar.querySelector('ul[aria-label="Filter aktif"]')!.parentElement!.className).toContain("order-[9]");
  await act(async () => button.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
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
  act(() => removeButton("Siklus berjalan").click());
  expect(url.spec.filters).not.toHaveProperty("cycle_ids");
  expect(url.spec.filters.q).toBe("login");
  // No chips, no row.
  renderFase2({ v: 1, filters: { ...EMPTY_FILTER.filters, q: "login" } }, onChange);
  expect(host.querySelector('ul[aria-label="Filter aktif"]')).toBeNull();
});

test("FilterBar without Fase 2 (api protocol < 3): only the 1.1 fields", () => {
  act(() => root.render(<FilterBar spec={EMPTY_FILTER} onChange={() => {}} members={[]} labels={LABELS} meId="me-id" shown={3} total={3} />));
  expect(host.querySelector('button[aria-label^="Siklus"]')).toBeNull();
  expect(host.querySelector('button[aria-label^="Filter lainnya"]')).toBeNull();
  expect(host.querySelector('button[aria-label^="Tipe"]')).not.toBeNull();
});


test("FilterBar: below 1280 the count shows '12 dari 340' and still reads the whole sentence; wide shows all of it", () => {
  const countEl = () => host.querySelector('[data-testid="filter-count"]')!;
  const seen = () => [...countEl().childNodes].filter((n) => !(n instanceof Element && n.classList.contains("sr-only"))).map((n) => n.textContent).join("");
  render(EMPTY_FILTER, 12);
  expect(seen()).toBe("Menampilkan 12 dari 340 task");
  act(() => root.unmount());
  root = createRoot(host);
  wide = false;
  render(EMPTY_FILTER, 12);
  expect(seen()).toBe("12 dari 340");
  expect(countEl().textContent).toBe("Menampilkan 12 dari 340 task");
});

test("FilterBar: the count has a thousands separator; countNoun names what it counts, also below 1280", () => {
  const countEl = () => host.querySelector('[data-testid="filter-count"]')!;
  const draw = (isWide: boolean, countNoun?: string) => {
    act(() => root.unmount());
    root = createRoot(host);
    wide = isWide;
    act(() => root.render(<FilterBar spec={EMPTY_FILTER} onChange={() => {}} members={[]} labels={LABELS} meId="me-id" shown={1017} total={12040} countNoun={countNoun} />));
  };
  const seen = () => [...countEl().childNodes].filter((n) => !(n instanceof Element && n.classList.contains("sr-only"))).map((n) => n.textContent).join("");
  draw(true);
  expect(seen()).toBe("Menampilkan 1.017 dari 12.040 task");
  draw(false);
  expect(seen()).toBe("1.017 dari 12.040");
  draw(true, "task di papan");
  expect(seen()).toBe("Menampilkan 1.017 dari 12.040 task di papan");
  draw(false, "task di papan");
  expect(seen()).toBe("1.017 dari 12.040 task di papan");
  expect(countEl().textContent).toBe("Menampilkan 1.017 dari 12.040 task di papan");
  // Only the count: the search box still looks for tasks.
  expect(host.querySelector('input[aria-label="Cari task"]')).not.toBeNull();
});

test("FilterBar: the right-hand group is [layout controls] [count] [switcher], also without a switcher", () => {
  const draw = (trailing?: React.ReactNode) =>
    act(() =>
      root.render(
        <FilterBar spec={EMPTY_FILTER} onChange={() => {}} members={[]} labels={LABELS} meId="me-id" shown={1} total={2} trailing={trailing} layoutControls={<button type="button">Kolom</button>} />,
      ),
    );
  draw(<nav>Tata letak</nav>);
  const group = () => host.querySelector('[data-testid="filter-count"]')!.parentElement!;
  expect([...group().children].map((c) => c.textContent)).toEqual(["Kolom", "Menampilkan 1 dari 2 task", "Tata letak"]);
  draw();
  expect([...group().children].map((c) => c.textContent)).toEqual(["Kolom", "Menampilkan 1 dari 2 task"]);
});
