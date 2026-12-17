import { act, useSyncExternalStore, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ListSort, ListSortUpdate } from "@/components/list/ListView";
import { createShortcutResolver, isShortcutBlocked } from "@/lib/shortcuts";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Status } from "@/lib/types";
import { sheetColumnsKey, type SheetColumnId } from "./columns";
import { SheetView, type SheetViewProps } from "./SheetView";
import { useSheetColumns } from "./useSheetColumns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/** The keys whose row rendered: each row renders its link once. */
const rendered = vi.hoisted(() => [] as string[]);
// Outside the App Router next/link ignores onNavigate: this one calls it as the app's does.
vi.mock("next/link", () => ({
  default: ({ onNavigate, href, className, tabIndex, children, ...data }: ComponentProps<"a"> & { onNavigate?: (e: { preventDefault: () => void }) => void; "data-sheet-cell"?: string }) => {
    rendered.push(String(children));
    return (
      <a
        href={href}
        className={className}
        tabIndex={tabIndex}
        data-sheet-cell={data["data-sheet-cell"]}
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
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }) }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const statuses: Status[] = [
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" },
  { id: "s-doing", name: "In Progress", category: "started", position: 2, color: "#000" },
];
const members: Member[] = [{ id: "u2", name: "Budi Santoso", handle: "budi", avatar_color: "#5b4cf0", role: "member" }];

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "s-todo", priority: "none",
    sort_key: `a${String(n).padStart(5, "0")}`, due_date: null, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const many = (n: number) => Array.from({ length: n }, (_, i) => item(i + 1));
const mapOf = (list: Item[]) => new Map(list.map((i) => [i.id, i]));

let host: HTMLDivElement;
let root: Root;
let height = 900;
let props: SheetViewProps;
const onOpen = vi.fn();
const onQuickAdd = vi.fn(async () => null);
let sort: ListSort = null;

beforeEach(() => {
  height = 900;
  sort = null;
  onOpen.mockClear();
  localStorage.clear();
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  // jsdom lays nothing out: the scroll box is `height` px tall.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1100);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function render(items: Item[], over: Partial<SheetViewProps> = {}) {
  props = {
    project, sync: new ProjectSync("p1", "u1"), statuses, items: mapOf(items), members, labels: [], cycles: new Map(), modules: new Map(), meta: new Map(), userId: "u1",
    hrefFor: (it) => `?item=${it.key}`, onOpen, onQuickAdd, quickAddDisabled: false, sort,
    onSortChange: (u: ListSortUpdate) => {
      sort = typeof u === "function" ? u(sort) : u;
    },
    noMatches: <p>Tidak ada task yang cocok dengan filter.</p>,
    ...over,
  };
  act(() => root.render(<SheetView {...props} />));
}
const rerender = (over: Partial<SheetViewProps>) => {
  props = { ...props, ...over };
  act(() => root.render(<SheetView {...props} />));
};

const grid = () => host.querySelector<HTMLElement>('[role="grid"]')!;
const bodyRows = () => [...grid().querySelectorAll<HTMLElement>("[data-item-id]")];
const rowOf = (n: number) => grid().querySelector<HTMLElement>(`[data-item-id="i${n}"]`);
const cell = (n: number, col: SheetColumnId) => rowOf(n)!.querySelector<HTMLElement>(`[data-sheet-cell="${col}"]`)!;
const header = (col: SheetColumnId) => grid().querySelector<HTMLElement>(`[role="columnheader"] [data-sheet-cell="${col}"], [role="columnheader"][data-sheet-cell="${col}"]`)!;
const tabStops = () => [...grid().querySelectorAll<HTMLElement>("*")].filter((e) => e.tabIndex >= 0);
const focused = () => {
  const el = document.activeElement as HTMLElement;
  return [el.closest("[data-item-id]")?.getAttribute("data-item-id") ?? (el.closest('[role="columnheader"]') ? "header" : null), el.getAttribute("data-sheet-cell")];
};
function press(key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    document.activeElement!.dispatchEvent(e);
  });
  return e;
}
const focus = (el: HTMLElement) => act(() => el.focus());

test("SheetView: 1200 items mount at most 60 rows; aria-rowcount 1201; aria-rowindex absolute", () => {
  render(many(1200));
  expect(grid().getAttribute("aria-label")).toBe("Tabel task");
  expect(grid().getAttribute("aria-rowcount")).toBe("1201");
  expect(grid().getAttribute("aria-colcount")).toBe("7");
  expect(grid().querySelectorAll('[role="row"]').length).toBeLessThanOrEqual(60);
  expect(bodyRows().length).toBeGreaterThan(20);
  expect(bodyRows().slice(0, 3).map((r) => r.getAttribute("aria-rowindex"))).toEqual(["2", "3", "4"]);
  expect(bodyRows()[0].querySelectorAll('[role="gridcell"]').length).toBe(7);

  const scroller = host.querySelector<HTMLElement>("[data-sheet-scroller]")!;
  act(() => {
    scroller.scrollTop = 20_000;
    scroller.dispatchEvent(new Event("scroll"));
  });
  expect(grid().querySelectorAll('[role="row"]').length).toBeLessThanOrEqual(60);
  const onScreen = rowOf(500)!;
  expect(onScreen.getAttribute("aria-rowindex")).toBe("501");
  expect(onScreen.style.top).toBe(`${499 * 40}px`);
});

test("Tab leaves the grid in one press and Shift+Tab comes back to the last cell", () => {
  render(many(5));
  // One tab stop: the first task's Kode until a cell was focused, then that cell.
  expect(tabStops()).toEqual([cell(1, "key")]);
  focus(cell(1, "key"));
  press("ArrowDown");
  press("ArrowRight");
  press("ArrowRight");
  expect(focused()).toEqual(["i2", "status"]);
  expect(tabStops()).toEqual([cell(2, "status")]);
  // Tab and Shift+Tab stay the browser's: with a single stop it leaves the grid, and comes back to it.
  expect(press("Tab").defaultPrevented).toBe(false);
  expect(press("Tab", { shiftKey: true }).defaultPrevented).toBe(false);
  act(() => (document.activeElement as HTMLElement).blur());
  expect(tabStops()).toEqual([cell(2, "status")]);
});

test("a key typed on a focused cell does not reach the N / G shortcuts", () => {
  render(many(3));
  const resolve = createShortcutResolver({ enabled: () => true, panelOpen: () => false });
  const seen: unknown[] = [];
  const listen = (e: KeyboardEvent) => seen.push(isShortcutBlocked(e), resolve(e));
  window.addEventListener("keydown", listen);
  focus(cell(2, "title"));
  for (const k of ["n", "g", "s", "?", "/"]) press(k);
  expect(seen).toEqual([true, null, true, null, true, null, true, null, true, null]);
  expect(focused()).toEqual(["i2", "title"]); // N did not go to the quick add either
  // Outside the grid N still does.
  act(() => (document.activeElement as HTMLElement).blur());
  act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true }));
  });
  window.removeEventListener("keydown", listen);
  expect(document.activeElement).toBe(host.querySelector("[data-quick-add]"));
});

test("arrows, Home/End and Ctrl+Home/End move the focus, also far outside the mounted rows", () => {
  render(many(300));
  focus(cell(1, "key"));
  press("End");
  expect(focused()).toEqual(["i1", "estimate"]);
  press("End", { ctrlKey: true });
  expect(focused()).toEqual(["i300", "estimate"]);
  press("Home");
  expect(focused()).toEqual(["i300", "key"]);
  press("Home", { ctrlKey: true });
  expect(focused()).toEqual(["header", "key"]);
  press("ArrowDown");
  expect(focused()).toEqual(["i1", "key"]);
  // The browser's and the system's own combinations are left alone.
  expect(press("ArrowLeft", { altKey: true }).defaultPrevented).toBe(false);
  expect(press("ArrowRight", { metaKey: true }).defaultPrevented).toBe(false);
  expect(focused()).toEqual(["i1", "key"]);
});

test("the focus stays on the same task through a remote change, a re-sort and a filter change", () => {
  const list = many(200);
  render(list);
  focus(cell(5, "status"));
  const node = cell(5, "status");

  rerender({ items: mapOf(list.map((i) => (i.id === "i5" ? { ...i, title: "Diganti Budi", version: 2 } : i))) });
  expect(focused()).toEqual(["i5", "status"]);
  expect(rowOf(5)!.textContent).toContain("Diganti Budi");

  // Sorted the other way round it is the 196th row: still mounted, still focused, the very same element.
  rerender({ sort: { key: "key", dir: "desc" } });
  expect(focused()).toEqual(["i5", "status"]);
  expect(rowOf(5)!.getAttribute("aria-rowindex")).toBe("197");
  expect(document.activeElement).toBe(node);
  press("ArrowDown");
  expect(focused()).toEqual(["i4", "status"]);

  rerender({ items: mapOf(list.filter((i) => i.number % 2 === 0)), filtered: true });
  expect(focused()).toEqual(["i4", "status"]);
});

test("a focused row scrolled out of view keeps the focus and the tab stop", () => {
  render(many(1200));
  focus(cell(3, "due"));
  const scroller = host.querySelector<HTMLElement>("[data-sheet-scroller]")!;
  act(() => {
    scroller.scrollTop = 30_000;
    scroller.dispatchEvent(new Event("scroll"));
  });
  expect(rowOf(700)).toBeNull();
  expect(rowOf(760)).not.toBeNull();
  expect(focused()).toEqual(["i3", "due"]);
  expect(tabStops()).toEqual([cell(3, "due")]);
  expect(grid().querySelectorAll('[role="row"]').length).toBeLessThanOrEqual(60);
});

test("a focused row or column that goes away hands the focus to its neighbour, never to <body>", () => {
  const list = many(6);
  render(list);
  focus(cell(3, "priority"));
  rerender({ items: mapOf(list.filter((i) => i.id !== "i3")) });
  expect(focused()).toEqual(["i4", "priority"]);
  // The last row: the one above it.
  focus(cell(6, "priority"));
  rerender({ items: mapOf(list.filter((i) => i.number <= 2)) });
  expect(focused()).toEqual(["i2", "priority"]);

  // Its column hidden (the Kolom menu in another tab of this browser).
  act(() => {
    localStorage.setItem(sheetColumnsKey("u1", "p1"), JSON.stringify(["key", "title", "status", "due"]));
    window.dispatchEvent(new StorageEvent("storage"));
  });
  expect(focused()).toEqual(["i2", "due"]);
  expect(grid().getAttribute("aria-colcount")).toBe("4");
  // Shown again: the focus stays where it is.
  act(() => {
    localStorage.removeItem(sheetColumnsKey("u1", "p1"));
    window.dispatchEvent(new StorageEvent("storage"));
  });
  expect(focused()).toEqual(["i2", "due"]);

  // No row left: the header cell of that column.
  rerender({ items: new Map() });
  expect(focused()).toEqual(["header", "due"]);
});

test("a row going away while the focus is elsewhere does not pull it into the grid", () => {
  const list = many(4);
  render(list);
  focus(cell(2, "key"));
  const input = host.querySelector<HTMLInputElement>("[data-quick-add]")!;
  focus(input);
  rerender({ items: mapOf(list.filter((i) => i.id !== "i2")) });
  expect(document.activeElement).toBe(input);
  // The grid's tab stop moved on to the row that took its place.
  expect(tabStops()).toEqual([cell(3, "key")]);
});

test("Enter or Space on Kode opens the panel; a task still being created has no link", () => {
  render([item(1), item(2, { id: "tmp-1", key: "BIL-…" })]);
  const link = cell(1, "key");
  expect(link.tagName).toBe("A");
  expect(link.getAttribute("href")).toBe("?item=BIL-1");
  focus(link);
  press(" ");
  expect(onOpen).toHaveBeenCalledTimes(1);
  act(() => link.click()); // what Enter does on a link
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(onOpen.mock.calls[0][0].id).toBe("i1");
  const temp = grid().querySelector<HTMLElement>('[data-item-id="tmp-1"]')!;
  expect(temp.querySelector("a")).toBeNull();
  expect(temp.getAttribute("aria-busy")).toBe("true");
});

test("header buttons write the sort and say which way it goes", () => {
  render(many(3));
  const th = () => header("due").closest('[role="columnheader"]')!;
  expect(th().getAttribute("aria-sort")).toBe("none");
  expect(header("due").tagName).toBe("BUTTON");
  act(() => header("due").click());
  expect(sort).toEqual({ key: "due", dir: "asc" });
  rerender({ sort });
  expect(th().getAttribute("aria-sort")).toBe("ascending");
  act(() => header("due").click());
  rerender({ sort });
  expect(th().getAttribute("aria-sort")).toBe("descending");
  act(() => header("due").click());
  expect(sort).toBeNull();
});

test("empty project, no filter matches, archived project", () => {
  render([]);
  expect(host.textContent).toContain("Belum ada task");
  const input = host.querySelector<HTMLInputElement>("[data-quick-add]")!;
  expect(input.placeholder).toBe("Tambah task… (Enter)");
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Tambah task pertama")!.click());
  expect(document.activeElement).toBe(input);
  // The first task arrives: the input is the same element and keeps the focus.
  rerender({ items: mapOf(many(1)) });
  expect(document.activeElement).toBe(input);

  rerender({ items: new Map(), filtered: true });
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
  expect(host.textContent).not.toContain("Belum ada task");

  rerender({ items: mapOf(many(2)), filtered: false, readOnly: true });
  expect(host.querySelector("[data-quick-add]")).toBeNull();
  expect(bodyRows().length).toBe(2);
});

test("every column shows its value", () => {
  localStorage.setItem(
    sheetColumnsKey("u1", "p1"),
    JSON.stringify(["key", "title", "status", "priority", "type", "assignees", "labels", "start", "due", "estimate", "cycle", "modules", "parent", "attachments", "created_at", "updated_at"]),
  );
  const it1 = item(1, {
    type: "bug", priority: "urgent", status_id: "s-doing", assignee_ids: ["u2"], label_ids: ["l1", "l2", "l3", "gone"], start_date: "2026-12-03", due_date: "2026-12-22",
    estimate_points: 0, cycle_id: "c1", module_ids: ["m1"], parent_id: "i2", attachment_count: 2, created_at: "2025-01-05T00:00:00Z",
  });
  render([it1, item(2)], {
    labels: ["Pembayaran", "Gudang", "Laporan"].map((name, i) => ({ id: `l${i + 1}`, project_id: "p1", name, color: "#f00" })),
    cycles: new Map([["c1", { id: "c1", name: "Sprint 12" } as never]]),
    modules: new Map([["m1", { id: "m1", name: "Kasir" } as never]]),
    meta: new Map([["i1", { blocked: false, progress: null, parentKey: "BIL-2" }]]),
  });
  const text = (c: SheetColumnId, n = 1) => rowOf(n)!.querySelector(`[data-sheet-cell="${c}"]`)!.textContent;
  expect(text("status")).toBe("In Progress");
  expect(text("priority")).toBe("Mendesak");
  expect(text("type")).toBe("🐞 Bug");
  expect(cell(1, "assignees").querySelector('[aria-label="Budi Santoso"]')).not.toBeNull();
  // Names in alphabetical order, the rest behind +N; a deleted label is skipped.
  expect(text("labels")).toBe("GudangLaporan+1");
  expect(text("start")).toBe("3 Des");
  expect(text("due")).toBe("22 Des");
  expect(text("estimate")).toBe("0");
  expect(text("cycle")).toBe("Sprint 12");
  expect(text("modules")).toBe("Kasir");
  expect(text("parent")).toContain("BIL-2");
  expect(text("attachments")).toContain("2");
  expect(text("created_at")).toBe("5 Jan 2025");
  // Nothing set: a dash for the eye, a word for screen readers.
  expect(text("estimate", 2)).toBe("–Kosong");
});

test("useSheetColumns: each user and project has its own choice; reset goes back to the defaults", () => {
  let a!: ReturnType<typeof useSheetColumns>;
  let b!: ReturnType<typeof useSheetColumns>;
  function Probe() {
    a = useSheetColumns("u1", "p1");
    b = useSheetColumns("u2", "p1");
    return null;
  }
  act(() => root.render(<Probe />));
  act(() => a.setColumns(["title", "due"]));
  expect(a.columns).toEqual(["key", "title", "due"]);
  expect(b.columns.length).toBe(7);
  expect(localStorage.getItem("pm-sheet-cols:u1:p1")).toBe('["key","title","due"]');
  act(() => a.reset());
  expect(a.columns.length).toBe(7);
  expect(localStorage.getItem("pm-sheet-cols:u1:p1")).toBeNull();
  // Storage refused: the choice still applies in this tab.
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceeded");
  });
  act(() => a.setColumns(["key", "title", "start"]));
  expect(a.columns).toEqual(["key", "title", "start"]);
  vi.mocked(Storage.prototype.setItem).mockRestore();
  act(() => a.reset());
  expect(a.columns.length).toBe(7);
});

/** SheetView on a live store, with the maps as the page hands them over. */
function liveSheet(list: Item[]) {
  const sync = new ProjectSync("p1", "u1");
  sync.setSnapshot({
    project, statuses, labels: [], members, items: list, seq: 10, protocol: 3,
    cycles: [{ id: "c1", name: "Sprint 12", version: 1 } as never],
    modules: [{ id: "m1", name: "Kasir", version: 1 } as never],
  });
  function Live() {
    const st = useSyncExternalStore(sync.subscribe, sync.getState);
    return <SheetView {...props} sync={sync} items={st.items} cycles={st.cycles} modules={st.modules} />;
  }
  render(list);
  act(() => root.render(<Live />));
  rendered.length = 0;
  return sync;
}

test("an event that is not about a row renders no row; one changed task renders its own row only", () => {
  const list = many(40);
  const sync = liveSheet(list);
  expect(bodyRows().length).toBeGreaterThan(20);
  act(() =>
    sync.onEvent({
      seq: 11, type: "comment.created", entity_id: "cm1", version: 1, actor_user_id: "u2", client_mutation_id: null,
      payload: { id: "cm1", item_id: "i3", kind: "member", version: 1, body: null, body_text: "halo", created_at: "2026-12-12T00:00:00Z" },
    } as never),
  );
  expect(rendered).toEqual([]);
  act(() =>
    sync.onEvent({ seq: 12, type: "item.updated", entity_id: "i3", version: 2, actor_user_id: "u2", client_mutation_id: null, payload: { ...list[2], title: "Baru", version: 2 } } as never),
  );
  expect(rendered).toEqual(["BIL-3"]);
  expect(rowOf(3)!.textContent).toContain("Baru");
});
