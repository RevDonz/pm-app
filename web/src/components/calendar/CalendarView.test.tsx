import { act, useEffect, useState, useSyncExternalStore, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Status, StatusCategory } from "@/lib/types";
import { CalendarView, type CalendarViewProps } from "./CalendarView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/** One entry per rendered chip (its link) and per rendered day cell (it builds its label). */
const rendered = vi.hoisted(() => ({ chips: [] as string[], days: [] as string[] }));
const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("next/link", () => ({
  default: ({ onNavigate, onKeyDown, "aria-describedby": describedBy, href, className, tabIndex, title, children }: ComponentProps<"a"> & { onNavigate?: (e: { preventDefault: () => void }) => void }) => {
    rendered.chips.push(href ?? "");
    return (
      <a
        href={href}
        className={className}
        tabIndex={tabIndex}
        title={title}
        aria-describedby={describedBy}
        onKeyDown={onKeyDown}
        onClick={(e) => {
          e.preventDefault();
          onNavigate?.({ preventDefault: () => {} });
        }}
      >
        {children}
      </a>
    );
  },
}));
vi.mock("@/lib/calendar", async (orig) => {
  const real = await orig<typeof import("@/lib/calendar")>();
  return {
    ...real,
    dayCellLabel: (date: string, n: number) => {
      rendered.days.push(date);
      return real.dayCellLabel(date, n);
    },
  };
});

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const status = (id: string, name: string, category: StatusCategory, position: number): Status => ({ id, name, category, position, color: "#000" });
const statuses = [status("todo", "To Do", "unstarted", 1), status("doing", "In Progress", "started", 2), status("done", "Done", "done", 3), status("no", "Batal", "cancelled", 4)];
const members: Member[] = [{ id: "u2", name: "Budi Santoso", handle: "budi", avatar_color: "#5b4cf0", role: "member" }];
const TODAY = "2026-12-12";

function item(n: number, due: string | null, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "todo", priority: "none",
    sort_key: `a${n}`, due_date: due, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const mapOf = (list: Item[]) => new Map(list.map((i) => [i.id, i]));

let host: HTMLDivElement;
let root: Root;
let narrow = false;
/** 768–1023 px. */
let tablet = false;
/** 1280 px and up: the tray is fixed beside the grid. */
let wide = false;
let props: CalendarViewProps;
let month = "2026-12";
/** The month the URL was last given; null: `cal=` removed. */
let written: string | null | undefined;
/** The month arrives with the next render, as useSearchParams answers a write in a transition. */
let late = false;
const onOpen = vi.fn();
const onQuickAdd = vi.fn<CalendarViewProps["onQuickAdd"]>(async () => null);

beforeEach(() => {
  narrow = tablet = wide = false;
  mocks.apiFetch.mockReset();
  dismissSnackbar();
  late = false;
  month = "2026-12";
  written = undefined;
  onOpen.mockClear();
  onQuickAdd.mockClear();
  window.matchMedia = ((q: string) => ({ matches: /max-width: 767px/.test(q) ? narrow : /max-width: 1023px/.test(q) ? narrow || tablet : /min-width: 1280px/.test(q) ? wide : false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const onMonthChange: CalendarViewProps["onMonthChange"] = (update) => {
  written = update === null ? null : update(written ?? month);
  if (!late) settleMonth();
};
let setMonth: (m: string) => void = () => {};
function settleMonth() {
  month = written ?? "2026-12";
  setMonth(month);
}
function Page(p: CalendarViewProps) {
  const [m, set] = useState(month);
  useEffect(() => void (setMonth = set), []);
  return <CalendarView {...p} month={m} />;
}

function render(items: Item[], over: Partial<CalendarViewProps> = {}) {
  props = {
    project, sync: new ProjectSync("p1", "u1"), statuses, members, items: mapOf(items), month, today: TODAY, onMonthChange, hrefFor: (it) => `?item=${it.key}`, onOpen, onQuickAdd,
    quickAddDisabled: false, noMatches: <p>Tidak ada task yang cocok dengan filter.</p>, ...over,
  };
  act(() => root.render(<Page {...props} />));
}
const rerender = (over: Partial<CalendarViewProps>) => {
  props = { ...props, ...over };
  act(() => root.render(<Page {...props} />));
};

const grid = () => host.querySelector<HTMLElement>('[role="grid"]')!;
const day = (date: string) => grid().querySelector<HTMLElement>(`[data-cal-day="${date}"]`)!;
const chips = (date: string) => [...day(date).querySelectorAll<HTMLElement>("[data-item-id]")];
const button = (name: string | RegExp, root: ParentNode = host) =>
  [...root.querySelectorAll<HTMLElement>("button")].find((b) => {
    const n = b.getAttribute("aria-label") ?? b.textContent ?? "";
    return typeof name === "string" ? n === name : name.test(n);
  });
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const click = async (el: HTMLElement | undefined) => {
  await act(async () => {
    el!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    el!.focus();
    el!.click();
    await new Promise((r) => setTimeout(r, 20));
  });
};
const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    document.activeElement!.dispatchEvent(e);
  });
  return e;
};
const focus = (el: HTMLElement) => act(() => el.focus());
const focusedDay = () => (document.activeElement as HTMLElement).dataset.calDay;
function type(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("the month grid: six rows of seven labelled days, Monday first, weekends shaded, today in a circle", () => {
  render([item(1, "2026-12-22"), item(2, "2026-12-22"), item(3, "2026-12-22")]);
  expect(grid().getAttribute("aria-label")).toBe("Kalender Desember 2026");
  expect([...grid().querySelectorAll('[role="columnheader"]')].map((h) => [h.textContent, h.getAttribute("aria-label")])).toEqual([
    ["Sen", "Senin"], ["Sel", "Selasa"], ["Rab", "Rabu"], ["Kam", "Kamis"], ["Jum", "Jumat"], ["Sab", "Sabtu"], ["Min", "Minggu"],
  ]);
  expect(grid().querySelectorAll('[role="row"]')).toHaveLength(7);
  const cells = [...grid().querySelectorAll<HTMLElement>('[role="gridcell"]')];
  expect(cells).toHaveLength(42);
  expect(cells[0].dataset.calDay).toBe("2026-11-30");
  expect(day("2026-12-22").getAttribute("aria-label")).toBe("Sel, 22 Des, 3 task");
  expect(day("2026-12-19").className).toContain("bg-surface-muted"); // Saturday
  expect(day("2026-12-18").className).not.toContain("bg-surface-muted");
  expect(cells.filter((c) => c.getAttribute("aria-current") === "date").map((c) => c.dataset.calDay)).toEqual([TODAY]);
  expect(host.querySelector("h2")!.textContent).toBe("Desember 2026");
});

test("4 tasks on a day: 3 chips and '+1 lainnya' named '+1 lainnya pada Sel, 22 Des'", async () => {
  render([item(1, "2026-12-22"), item(2, "2026-12-22", { priority: "urgent" }), item(3, "2026-12-22", { status_id: "done" }), item(4, "2026-12-22")]);
  expect(chips("2026-12-22").map((c) => c.dataset.itemId)).toEqual(["i2", "i1", "i4"]);
  const more = button("+1 lainnya pada Sel, 22 Des", day("2026-12-22"))!;
  expect(more.textContent).toBe("+1 lainnya");
  await click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(dialog()!.textContent).toContain("Sel, 22 Des");
  expect([...dialog()!.querySelectorAll<HTMLElement>("[data-item-id]")].map((c) => c.dataset.itemId)).toEqual(["i2", "i1", "i4", "i3"]);
});

test("overdue chip has the danger border, the icon and 'lewat tenggat'", () => {
  render([
    item(1, "2026-12-11", { type: "bug" }),
    item(2, "2026-12-11", { status_id: "done" }),
    item(3, "2026-12-11", { status_id: "no" }),
    item(4, TODAY),
  ]);
  const [late1, done, cancelled] = chips("2026-12-11").map((c) => c.querySelector("a")!);
  expect(late1.className).toContain("border-danger");
  expect(late1.querySelector("svg.lucide-circle-alert, svg.lucide-alert-circle")).not.toBeNull();
  expect(late1.textContent).toContain("lewat tenggat");
  expect(late1.textContent).toContain("🐞");
  expect(late1.textContent).toContain("BIL-1");
  for (const [chip, word] of [[done, "selesai"], [cancelled, "dibatalkan"]] as const) {
    expect(chip.className).not.toContain("border-danger");
    expect(chip.textContent).not.toContain("lewat tenggat");
    expect(chip.querySelector("svg.lucide-check")).not.toBeNull();
    expect(chip.textContent).toContain(word);
  }
  expect(chips(TODAY)[0].textContent).not.toContain("lewat tenggat"); // due today is not late
});

test("a chip opens the task; a temporary one is not a link", async () => {
  render([item(1, "2026-12-22"), { ...item(2, "2026-12-22"), id: "tmp-1" }]);
  await click(chips("2026-12-22")[0].querySelector("a")!);
  expect(onOpen.mock.calls.map((c) => c[0].id)).toEqual(["i1"]);
  expect(chips("2026-12-22")[1].querySelector("a")).toBeNull();
});

test("‹ › compose on the last written month; Hari ini removes cal=", async () => {
  late = true;
  render([]);
  // Two clicks before the URL has answered: two months on.
  await click(button("Bulan berikutnya"));
  await click(button("Bulan berikutnya"));
  expect(written).toBe("2027-02");
  act(settleMonth);
  expect(host.querySelector("h2")!.textContent).toBe("Februari 2027");
  late = false;
  await click(button("Bulan sebelumnya"));
  expect(written).toBe("2027-01");
  await click(button("Hari ini"));
  expect(written).toBeNull();
  expect(host.querySelector("h2")!.textContent).toBe("Desember 2026");
  expect(day(TODAY).tabIndex).toBe(0);
});

test("one tab stop: arrows, Home and End move between days; the controls of that day follow it in the Tab order", () => {
  render([item(1, "2026-12-13"), item(2, "2026-12-20")]);
  const stops = () => [...grid().querySelectorAll<HTMLElement>("*")].filter((e) => e.tabIndex >= 0);
  expect(stops()[0]).toBe(day(TODAY));
  focus(day(TODAY));
  expect(press("ArrowRight").defaultPrevented).toBe(true);
  expect(focusedDay()).toBe("2026-12-13");
  expect(stops()).toEqual([day("2026-12-13"), button("Tambah task bertenggat Min, 13 Des", grid()), chips("2026-12-13")[0].querySelector("a"), button("Menu BIL-1", grid())]);
  press("ArrowDown");
  expect(focusedDay()).toBe("2026-12-20");
  press("Home");
  expect(focusedDay()).toBe("2026-12-14");
  press("End");
  expect(focusedDay()).toBe("2026-12-20");
  press("ArrowUp");
  press("ArrowLeft");
  expect(focusedDay()).toBe("2026-12-12");
  expect(press("Tab").defaultPrevented).toBe(false);
  expect(press("ArrowRight", { altKey: true }).defaultPrevented).toBe(false); // the browser's
});

test("the focus follows the date across months, also while the URL is still answering", () => {
  late = true;
  render([]);
  focus(day("2027-01-07")); // a trailing day of December's grid: no month change yet
  expect(written).toBeUndefined();
  press("ArrowDown"); // 14 Jan is outside the grid
  expect(written).toBe("2027-01");
  expect(focusedDay()).toBe("2027-01-07"); // the focus waits for the new month, on the day it was
  press("ArrowDown"); // a second press before the new month is on screen
  act(settleMonth);
  expect(focusedDay()).toBe("2027-01-21");
  press("PageUp");
  act(settleMonth);
  expect(host.querySelector("h2")!.textContent).toBe("Desember 2026");
  expect(focusedDay()).toBe("2026-12-21");
  focus(day("2026-12-31"));
  press("PageDown");
  press("PageDown"); // counts from the day asked for, not from the one still on screen
  expect(written).toBe("2027-02");
  act(settleMonth);
  expect(focusedDay()).toBe("2027-02-28");
});

test("the month changes under the focus (the WIB day rolls over): the same day number keeps it; a button elsewhere keeps its own", async () => {
  render([]);
  focus(day("2026-12-12"));
  act(() => setMonth("2027-01"));
  expect(focusedDay()).toBe("2027-01-12");
  await click(button("Bulan berikutnya"));
  expect(document.activeElement).toBe(button("Bulan berikutnya"));
});

test("someone else moves the focused task away: the focus stays in the grid, on its day", () => {
  const list = [item(1, "2026-12-22"), item(2, "2026-12-23")];
  render(list);
  focus(chips("2026-12-22")[0].querySelector("a")!);
  rerender({ items: mapOf([item(1, "2026-12-24"), list[1]]) });
  expect(focusedDay()).toBe("2026-12-22");
  // The last task of the filter disappears: still there.
  rerender({ items: new Map(), filtered: true });
  expect(focusedDay()).toBe("2026-12-22");
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
});

test("Enter opens the day's list; Esc gives the focus back to the day; a task in it opens from the day", async () => {
  render([item(1, "2026-12-22")]);
  focus(day("2026-12-22"));
  press("Enter");
  expect(dialog()).not.toBeNull();
  expect(document.activeElement).toBe(dialog()!.querySelector("a"));
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(dialog()).toBeNull();
  expect(focusedDay()).toBe("2026-12-22");
  press("Enter");
  // The task panel remembers what had the focus when it opens.
  let opener: Element | null = null;
  onOpen.mockImplementationOnce(() => (opener = document.activeElement));
  await click(dialog()!.querySelector<HTMLElement>("a")!);
  await act(async () => await new Promise((r) => setTimeout(r, 20)));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(opener).toBe(day("2026-12-22"));
  expect(dialog()).toBeNull();

  focus(day("2026-12-23"));
  press("Enter");
  expect(dialog()!.textContent).toContain("Tidak ada task bertenggat.");
});

test("+ on a day: the text survives a remote change and a new WIB day; the task gets the day that was on screen", async () => {
  render([item(1, "2026-12-31")]);
  await click(button("Tambah task bertenggat Kam, 31 Des", day("2026-12-31")));
  const input = dialog()!.querySelector<HTMLInputElement>("input")!;
  expect(input.getAttribute("aria-label")).toBe("Tambah task bertenggat Kam, 31 Des");
  type(input, "Tutup buku");
  rerender({ items: mapOf([item(1, "2026-12-31", { title: "Diganti Budi", version: 2 }), item(5, "2026-12-31")]) });
  rerender({ today: "2027-01-01" });
  act(() => setMonth("2027-02")); // even when its day is no longer in the grid
  expect(dialog()!.querySelector("input")).toBe(input);
  // A reload of the project disables it for a moment (the browser then drops the focus): it is back afterwards.
  rerender({ quickAddDisabled: true });
  act(() => input.blur());
  rerender({ quickAddDisabled: false });
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("Tutup buku");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(onQuickAdd.mock.calls).toEqual([["Tutup buku", "todo", { due_date: "2026-12-31" }]]);
  expect(input.value).toBe(""); // ready for the next one
});

test("the quick add above the grid creates without a due date; N focuses it", async () => {
  render([]);
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true }));
  });
  const input = host.querySelector<HTMLInputElement>("[data-quick-add]")!;
  expect(document.activeElement).toBe(input);
  type(input, "Biasa");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(onQuickAdd.mock.calls).toEqual([["Biasa", "todo"]]);
});

test("the bar for a month without due tasks, not with a filter; NoFilterMatches; an empty project", () => {
  const bar = "Tidak ada task bertenggat di bulan ini.";
  // A task on a trailing day of January is not in December.
  render([item(1, "2027-01-05"), item(2, null)]);
  expect(host.textContent).toContain(bar);
  rerender({ filtered: true });
  expect(host.textContent).not.toContain(bar);
  expect(host.textContent).toContain("Tidak ada task yang cocok di bulan ini.");
  rerender({ filtered: false, items: mapOf([item(1, "2026-12-05")]) });
  expect(host.textContent).not.toContain(bar);
  rerender({ items: new Map() });
  expect(host.textContent).toContain("Belum ada task");
  expect(host.textContent).not.toContain(bar);
  // Below the grid, which keeps its place.
  expect(grid()!.compareDocumentPosition(host.querySelector("#empty-project-title")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("an archived project: no + and no quick add, the days still open", () => {
  render([item(1, "2026-12-22")], { readOnly: true });
  expect(host.querySelector("[data-quick-add]")).toBeNull();
  expect(button(/^Tambah task/)).toBeUndefined();
  focus(day("2026-12-22"));
  press("Enter");
  expect(dialog()).not.toBeNull();
});

test("an event about no shown task renders no day and no chip; one changed task renders its own day and chip only", () => {
  const list = [item(1, "2026-12-22"), item(2, "2026-12-22"), item(3, "2026-12-23"), item(4, null)];
  const sync = new ProjectSync("p1", "u1");
  sync.setSnapshot({ project, statuses, labels: [], members, items: list, seq: 10, protocol: 3 });
  function Live() {
    const st = useSyncExternalStore(sync.subscribe, sync.getState);
    return <CalendarView {...props} sync={sync} items={st.items} statuses={st.statuses} members={st.members} />;
  }
  render(list);
  act(() => root.render(<Live />));
  const reset = () => (rendered.chips.length = rendered.days.length = 0);
  const send = (seq: number, type: string, entity_id: string, payload: unknown) =>
    act(() => sync.onEvent({ seq, type, entity_id, version: seq, actor_user_id: "u2", client_mutation_id: null, payload } as never));
  reset();
  send(11, "comment.created", "cm1", { id: "cm1", item_id: "i3", kind: "member", version: 1, body: null, body_text: "halo", created_at: "2026-12-12T00:00:00Z" });
  send(12, "item.updated", "i4", { ...list[3], title: "Tanpa tenggat", version: 12 });
  expect(rendered).toEqual({ chips: [], days: [] });
  send(13, "item.updated", "i1", { ...list[0], title: "Baru", version: 13 });
  expect(rendered).toEqual({ chips: ["?item=BIL-1"], days: ["2026-12-22"] });
  expect(day("2026-12-22").textContent).toContain("Baru");
  // Moving the tab stop renders the two days it left and reached.
  reset();
  focus(day("2026-12-16"));
  press("ArrowRight");
  expect(rendered.days.sort()).toEqual([TODAY, "2026-12-16", "2026-12-16", "2026-12-17"]);
});

test("a chip says its category in words, not only by its tint", async () => {
  render([item(1, "2026-12-09", { status_id: "doing" }), item(2, "2026-12-22", { status_id: "done" })]);
  const late1 = chips("2026-12-09")[0].querySelector("a")!;
  expect(late1.title).toBe("BIL-1 Task 1 · Sedang dikerjakan · Lewat tenggat");
  expect(late1.textContent).toContain(", sedang dikerjakan, lewat tenggat");
  const done = chips("2026-12-22")[0].querySelector("a")!;
  expect(done.title).toBe("BIL-2 Task 2 · Selesai");
  expect(done.textContent).toContain(", selesai");
  // In the day's list there is room for the word itself.
  focus(day("2026-12-09"));
  press("Enter");
  const word = [...dialog()!.querySelectorAll("a span")].find((s) => s.textContent === "Sedang dikerjakan");
  expect(word).toBeDefined();
  expect(word!.className).not.toContain("sr-only");
});

test("768 px: two chips of two lines, the whole key on the first", () => {
  tablet = true;
  render([1, 2, 3, 4].map((n) => item(n, "2026-12-22")));
  expect(chips("2026-12-22")).toHaveLength(2);
  expect(button("+2 lainnya pada Sel, 22 Des", day("2026-12-22"))).toBeDefined();
  const a = chips("2026-12-22")[0].querySelector("a")!;
  expect(a.className).toContain("h-[34px]");
  expect(a.firstElementChild!.textContent).toBe("BIL-1");
});

const enter = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
const tick = () => act(async () => await new Promise((r) => setTimeout(r, 20)));
const closePopover = async () => {
  act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await tick();
};
const plus = (date: string, name: string) => button(`Tambah task bertenggat ${name}`, day(date));

test("a create that fails after the popover closed is told, and brings the day and the text back", async () => {
  let answer: (error: string | null) => void = () => {};
  onQuickAdd.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  render([]);
  await click(plus("2026-12-22", "Sel, 22 Des"));
  type(dialog()!.querySelector("input")!, "Kirim faktur !bug");
  await act(async () => void enter(dialog()!.querySelector("input")!));
  await closePopover();
  // On its way: opening the day again does not offer the same text a second time.
  await click(plus("2026-12-22", "Sel, 22 Des"));
  expect(dialog()!.querySelector("input")!.value).toBe("");
  await closePopover();
  act(() => setMonth("2027-03"));
  await act(async () => answer("Tidak dapat terhubung ke server"));
  const snack = getSnackbar()!;
  expect(snack.text).toContain("Kirim faktur");
  expect(snack.text).toContain("Tidak dapat terhubung ke server");
  expect(snack.action!.label).toBe("Buka lagi");
  await act(async () => snack.action!.run());
  await tick();
  expect(host.querySelector("h2")!.textContent).toBe("Desember 2026");
  const input = dialog()!.querySelector("input")!;
  expect(input.getAttribute("aria-label")).toBe("Tambah task bertenggat Sel, 22 Des");
  expect(input.value).toBe("Kirim faktur !bug");
});

test("a create that fails with the popover open says so in the popover only", async () => {
  onQuickAdd.mockImplementationOnce(async () => "Judul terlalu panjang");
  render([]);
  await click(plus("2026-12-22", "Sel, 22 Des"));
  type(dialog()!.querySelector("input")!, "Panjang");
  await act(async () => void enter(dialog()!.querySelector("input")!));
  expect(dialog()!.textContent).toContain("Judul terlalu panjang");
  expect(getSnackbar()).toBeNull();
});

test("unsent text stays with its day through a stray click; a sent one does not come back", async () => {
  render([]);
  await click(plus("2026-12-22", "Sel, 22 Des"));
  type(dialog()!.querySelector("input")!, "Belum selesai");
  await closePopover();
  await click(plus("2026-12-23", "Rab, 23 Des"));
  expect(dialog()!.querySelector("input")!.value).toBe("");
  await closePopover();
  await click(plus("2026-12-22", "Sel, 22 Des"));
  expect(dialog()!.querySelector("input")!.value).toBe("Belum selesai");
  await act(async () => void enter(dialog()!.querySelector("input")!));
  await closePopover();
  await click(plus("2026-12-22", "Sel, 22 Des"));
  expect(dialog()!.querySelector("input")!.value).toBe("");
});

test("the project is archived while a day's quick add is open: it closes, the focus goes to the grid", async () => {
  render([]);
  await click(plus("2026-12-22", "Sel, 22 Des"));
  rerender({ readOnly: true });
  await tick();
  expect(dialog()).toBeNull();
  expect(focusedDay()).toBe("2026-12-22");
});

test("Hari ini scrolls to today every time, and nothing else ever does", async () => {
  const scrolled: (string | undefined)[] = [];
  Element.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this.dataset.calDay);
  };
  try {
    render([item(1, "2026-12-22")]);
    await click(button("Hari ini"));
    await click(button("Hari ini"));
    expect(scrolled).toEqual([TODAY, TODAY]);
    rerender({ items: mapOf([item(1, "2026-12-23", { version: 2 })]) });
    expect(scrolled).toHaveLength(2);
    // From another month: once, when its month is on screen.
    late = true;
    await click(button("Bulan berikutnya"));
    act(settleMonth);
    await click(button("Hari ini"));
    expect(scrolled).toHaveLength(2);
    act(settleMonth);
    expect(scrolled).toEqual([TODAY, TODAY, TODAY]);
    rerender({ items: new Map() });
    expect(scrolled).toHaveLength(3);
    // Asked for, then left again before it arrived: no jump later.
    await click(button("Bulan berikutnya"));
    act(settleMonth);
    await click(button("Hari ini"));
    await click(button("Bulan berikutnya"));
    act(settleMonth);
    await click(button("Bulan sebelumnya"));
    act(settleMonth);
    expect(scrolled).toHaveLength(3);
  } finally {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

// --- moving due dates (T12); dragging itself: useCalendarDnd.test.tsx and calendar.spec.ts

/** The view on a live store whose api applies every PATCH. */
function liveView(list: Item[], over: Partial<CalendarViewProps> = {}) {
  const sync = new ProjectSync("p1", "u1");
  sync.setSnapshot({ project, statuses, labels: [], members, items: list, seq: 10, protocol: 3 });
  mocks.apiFetch.mockImplementation(async (url: string, opts: { json: Partial<Item> }) => {
    const it = sync.getState().items.get(url.split("/").at(-1)!)!;
    return { ...it, ...opts.json, version: it.version + 1 };
  });
  function Live() {
    const st = useSyncExternalStore(sync.subscribe, sync.getState);
    return <CalendarView {...props} sync={sync} items={st.items} />;
  }
  render(list, over);
  act(() => root.render(<Live />));
  return sync;
}
const bodies = () => mocks.apiFetch.mock.calls.map((c) => c[1].json);
const settle = () => act(async () => await new Promise((r) => setTimeout(r, 80)));
/** Opens a chip's ⋯ with the keyboard and picks `name`. */
async function choose(menu: HTMLElement | undefined, name: string) {
  act(() => menu!.focus());
  press("Enter");
  await settle();
  const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === name)!;
  act(() => entry.focus());
  press("Enter");
  await settle();
}
function pick(value: string) {
  const input = dialog()!.querySelector<HTMLInputElement>('input[type="date"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = () => act(async () => void dialog()!.querySelector("form")!.requestSubmit());

test("⋯ Pindah ke tanggal… moves the task, its start along, and the focus goes with it", async () => {
  const sync = liveView([item(1, "2026-12-22", { start_date: "2026-12-20" })]);
  await choose(button("Menu BIL-1", grid()), "Pindah ke tanggal…");
  expect(dialog()!.textContent).toContain("Pindah BIL-1 ke tanggal");
  expect(dialog()!.querySelector<HTMLInputElement>("input")!.value).toBe("2026-12-22");
  pick("");
  await submit();
  expect(dialog()!.textContent).toContain("Tanggal belum lengkap.");
  pick("2026-12-18");
  expect(dialog()!.textContent).toContain("Tanggal mulai ikut dipindah ke 16 Des.");
  await submit();
  await settle();
  expect(dialog()).toBeNull();
  expect(bodies()).toEqual([{ due_date: "2026-12-18", start_date: "2026-12-16" }]);
  expect(sync.getState().items.get("i1")!.due_date).toBe("2026-12-18");
  expect(document.activeElement).toBe(chips("2026-12-18")[0].querySelector("a"));
  expect(getSnackbar()!.action!.label).toBe("Urungkan");
});

test("an untouched date dialog writes nothing, also after someone else moved the task", async () => {
  const sync = liveView([item(1, "2026-12-22")]);
  await choose(button("Menu BIL-1", grid()), "Pindah ke tanggal…");
  act(() => sync.onEvent({ seq: 11, type: "item.updated", entity_id: "i1", version: 2, actor_user_id: "u2", client_mutation_id: null, payload: item(1, "2026-12-28", { version: 2 }) } as never));
  await submit();
  await settle();
  expect(dialog()).toBeNull();
  expect(bodies()).toEqual([]);
  expect(sync.getState().items.get("i1")!.due_date).toBe("2026-12-28");
});

test("a chip in the day's popover is not lifted by Space: ⋯ is its keyboard path", async () => {
  liveView([item(1, "2026-12-22")]);
  const inCell = chips("2026-12-22")[0].querySelector("a")!;
  expect(inCell.getAttribute("aria-describedby")).not.toBeNull();
  await focus(day("2026-12-22"));
  await act(async () => void enter(day("2026-12-22")));
  await tick();
  const listed = dialog()!.querySelector<HTMLElement>("[data-item-id] a")!;
  expect(listed.getAttribute("aria-describedby")).toBeNull();
  const space = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
  await act(async () => void listed.dispatchEvent(space));
  expect(space.defaultPrevented).toBe(false);
});

test("⋯ Hapus tenggat: the task leaves the grid, the focus stays on its day and the counter knows", async () => {
  liveView([item(1, "2026-12-22"), item(2, null)]);
  expect(button("Tanpa tenggat (1)")).toBeDefined();
  await choose(button("Menu BIL-1", grid()), "Hapus tenggat");
  expect(bodies()).toEqual([{ due_date: null }]);
  expect(chips("2026-12-22")).toEqual([]);
  expect(focusedDay()).toBe("2026-12-22");
  expect(button("Tanpa tenggat (2)")).toBeDefined();
});

test("the date dialog closes by itself when its task is deleted", async () => {
  const sync = liveView([item(1, "2026-12-22")]);
  await choose(button("Menu BIL-1", grid()), "Pindah ke tanggal…");
  act(() => sync.onEvent({ seq: 11, type: "item.deleted", entity_id: "i1", version: 2, actor_user_id: "u2", client_mutation_id: null, payload: { id: "i1", version: 2 } } as never));
  await settle();
  expect(dialog()).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
});

test("below 1280 px the tray opens from the month header, not as a modal; Esc inside closes it", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(260);
  liveView([item(1, "2026-12-22"), item(2, null), item(3, null, { priority: "urgent", title: "Ide kasir" }), item(4, "2026-12-22"), item(5, "2026-12-22")]);
  const trigger = button("Tanpa tenggat (2)")!;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-tray]")).toBeNull();
  expect(chips("2026-12-22")).toHaveLength(3);
  await click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const tray = host.querySelector<HTMLElement>("[data-tray]")!;
  expect(trigger.getAttribute("aria-controls")).toBe(tray.id);
  expect(tray.closest('[role="dialog"]')).toBeNull();
  const rows = () => [...tray.querySelectorAll<HTMLElement>("[data-item-id]")].map((r) => r.dataset.itemId);
  expect(rows()).toEqual(["i3", "i2"]);
  // The grid beside it is narrower: two-line chips.
  expect(chips("2026-12-22")).toHaveLength(2);
  const search = tray.querySelector("input")!;
  type(search, "bil-2");
  expect(rows()).toEqual(["i2"]);
  type(search, "zzz");
  expect(tray.textContent).toContain("Tidak ada task yang cocok.");
  type(search, "");
  await choose(button("Menu BIL-3", tray), "Atur tenggat…");
  pick("2026-12-24");
  await submit();
  await settle();
  expect(bodies()).toEqual([{ due_date: "2026-12-24" }]);
  expect(document.activeElement).toBe(chips("2026-12-24")[0].querySelector("a"));
  expect(rows()).toEqual(["i2"]);
  act(() => search.focus());
  press("Escape");
  expect(host.querySelector("[data-tray]")).toBeNull();
  expect(document.activeElement).toBe(button("Tanpa tenggat (1)"));
  vi.restoreAllMocks();
});

test("from 1280 px the tray is always there; its empty texts", () => {
  wide = true;
  render([item(1, "2026-12-22")]);
  const tray = () => host.querySelector<HTMLElement>("[data-tray]")!;
  expect(tray().textContent).toContain("Tanpa tenggat (0)");
  expect(tray().textContent).toContain("Semua task sudah punya tenggat.");
  expect(host.querySelector("[data-tray-button]")).toBeNull();
  rerender({ filtered: true });
  expect(tray().textContent).not.toContain("Semua task sudah punya tenggat.");
  rerender({ readOnly: true });
  expect(tray()).toBeNull();
  expect(button(/^Menu /)).toBeUndefined();
});

test("the quick add above says where a task without a due date went while the tray is closed", async () => {
  render([item(1, "2026-12-22")]);
  const input = host.querySelector<HTMLInputElement>("[data-quick-add]")!;
  type(input, "Biasa !bug");
  await act(async () => void enter(input));
  expect(host.textContent).toContain("Biasa masuk ke Tanpa tenggat.");
  await click(button("Lihat"));
  expect(host.querySelector("[data-tray]")).not.toBeNull();
  expect(document.activeElement).toBe(button(/^Tanpa tenggat/));
  expect(host.textContent).not.toContain("masuk ke Tanpa tenggat.");
});

test("768 px with the tray open: a day shows how many tasks it has, and opens them", async () => {
  tablet = true;
  render([1, 2].map((n) => item(n, "2026-12-22")));
  await click(button("Tanpa tenggat (0)"));
  expect(chips("2026-12-22")).toEqual([]);
  const count = button("2 task pada Sel, 22 Des", day("2026-12-22"))!;
  expect(count.textContent).toBe("2");
  await click(count);
  expect(dialog()!.querySelectorAll("[data-item-id]")).toHaveLength(2);
});

// --- phones

test("agenda: the month's days that have tasks, as headers with 44 px rows; no grid, no +", () => {
  narrow = true;
  render([item(1, "2026-12-22"), item(2, "2026-12-03"), item(3, "2026-11-30"), item(4, null), item(5, "2026-12-22", { priority: "high" })]);
  expect(host.querySelector('[role="grid"]')).toBeNull();
  const days = [...host.querySelectorAll<HTMLElement>("[data-agenda-day]")];
  expect(days.map((d) => [d.querySelector("h3")!.textContent, [...d.querySelectorAll<HTMLElement>("[data-item-id]")].map((r) => r.dataset.itemId)])).toEqual([
    ["Kam, 3 Des", ["i2"]],
    ["Sel, 22 Des", ["i5", "i1"]],
  ]);
  expect(days[0].querySelector("h3")!.className).toContain("sticky");
  expect(days[0].querySelector("a")!.className).toContain("min-h-11");
  expect(button(/^Tambah task/)).toBeUndefined();
  expect(host.querySelector("[data-quick-add]")).not.toBeNull();
  // The week strip: the days with tasks jump to their header.
  const strip = host.querySelector<HTMLElement>('[role="group"][aria-label="Pilih hari"]')!;
  expect([...strip.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Kam, 3 Des, 1 task", "Sel, 22 Des, 2 task"]);
  // December begins on a Tuesday: the Monday before it keeps its name, without a day.
  expect(strip.firstElementChild!.firstElementChild!.textContent).toBe("Sen");
  act(() => strip.querySelectorAll("button")[1].click());
  expect(document.activeElement).toBe(days[1].querySelector("h3"));
});

test("agenda: an empty month, and 'Tanpa tenggat (n)' opens the list; a tap opens the task", async () => {
  narrow = true;
  render([item(1, null, { title: "Ide lama" }), item(2, null, { priority: "urgent" })]);
  expect(host.textContent).toContain("Tidak ada task bertenggat bulan ini.");
  rerender({ filtered: true });
  expect(host.textContent).toContain("Tidak ada task yang cocok di bulan ini.");
  rerender({ filtered: false });
  const trigger = button("Tanpa tenggat (2)")!;
  await click(trigger);
  const rows = [...dialog()!.querySelectorAll<HTMLElement>("[data-item-id]")];
  expect(rows.map((r) => r.dataset.itemId)).toEqual(["i2", "i1"]);
  let opener: Element | null = null;
  onOpen.mockImplementationOnce(() => (opener = document.activeElement));
  await click(rows[1].querySelector("a")!);
  await act(async () => await new Promise((r) => setTimeout(r, 20)));
  expect(dialog()).toBeNull();
  expect(onOpen.mock.calls.map((c) => c[0].id)).toEqual(["i1"]);
  expect(opener).toBe(trigger);

  rerender({ items: mapOf([item(1, "2026-12-01")]) });
  await click(button("Tanpa tenggat (0)"));
  expect(dialog()!.textContent).toContain("Semua task sudah punya tenggat.");
});
