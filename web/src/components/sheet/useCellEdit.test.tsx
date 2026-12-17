import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ListSort } from "@/components/list/ListView";
import type { DropInterceptor } from "@/components/board/useMoveItem";
import { ApiError } from "@/lib/api";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync, removeItem } from "@/lib/sync/ProjectSync";
import type { Item, Project, Snapshot } from "@/lib/types";
import { sheetColumnsKey, SHEET_COLUMNS, type SheetColumnId } from "./columns";
import { SheetView, type SheetViewProps } from "./SheetView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), rendered: [] as string[] }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("@/lib/confetti", () => ({ celebrateIfAllowed: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }) }));
// One per rendered row (see SheetView.test.tsx).
vi.mock("next/link", () => ({
  default: ({ href, tabIndex, children, ...data }: { href: string; tabIndex: number; children: string; "data-sheet-cell"?: string }) => {
    mocks.rendered.push(children);
    return (
      <a href={href} tabIndex={tabIndex} data-sheet-cell={data["data-sheet-cell"]}>
        {children}
      </a>
    );
  },
}));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "s-todo", priority: "none",
    sort_key: `a${String(n).padStart(5, "0")}`, due_date: null, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let seq = 10;
/** The server: each PATCH or move answers the task with the sent fields, one version up. */
let server: Map<string, Item>;
let setProps: (over: Partial<SheetViewProps>) => void;

beforeEach(() => {
  seq = 10;
  localStorage.clear();
  localStorage.setItem(sheetColumnsKey("u1", "p1"), JSON.stringify(SHEET_COLUMNS.map((c) => c.id)));
  dismissSnackbar();
  mocks.rendered.length = 0;
  mocks.apiFetch.mockReset();
  mocks.apiFetch.mockImplementation(async (path: string, init: { json: Partial<Item> }) => {
    const id = /items\/([^/]+)/.exec(path)![1];
    const next = { ...server.get(id)!, ...init.json, version: server.get(id)!.version + 1 };
    server.set(id, next);
    return next;
  });
  window.matchMedia = (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1100);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(items: Item[], over: Partial<SheetViewProps> = {}) {
  server = new Map(items.map((i) => [i.id, i]));
  sync = new ProjectSync("p1", "u1");
  const snap = {
    project,
    statuses: [
      { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" },
      { id: "s-doing", name: "In Progress", category: "started", position: 2, color: "#000" },
      { id: "s-wait", name: "Menunggu Konfirmasi", category: "awaiting_confirmation", position: 3, color: "#000" },
    ],
    labels: ["Gudang", "Kasir", "Laporan"].map((name, i) => ({ id: `l${i + 1}`, project_id: "p1", name, color: "#f00" })),
    members: ["Ani", "Budi", "Citra"].map((name, i) => ({ id: `u${i + 1}`, name, handle: name.toLowerCase(), avatar_color: "#5b4cf0", role: "member" })),
    cycles: [
      { id: "c1", name: "Sprint 12", start_date: day(-2), end_date: day(10), version: 1 },
      { id: "c0", name: "Sprint 11", start_date: day(-20), end_date: day(-5), version: 1 },
    ],
    modules: [{ id: "m1", name: "Kasir", version: 1 }, { id: "m2", name: "Stok", version: 1 }],
    items, seq: 10, protocol: 3,
  } as unknown as Snapshot;
  sync.setSnapshot(snap);
  let props: Partial<SheetViewProps> = { sort: null as ListSort, ...over };
  function Live() {
    const st = useSyncExternalStore(sync.subscribe, sync.getState);
    return (
      <SheetView
        project={project} sync={sync} userId="u1" statuses={st.statuses} items={st.items} members={st.members} labels={st.labels} cycles={st.cycles} modules={st.modules}
        hrefFor={href} onQuickAdd={quickAdd} quickAddDisabled={false} sort={null} onSortChange={sortChange} noMatches="Tidak cocok" {...props}
      />
    );
  }
  const draw = () => act(() => root.render(<Live key="live" />));
  setProps = (o) => {
    props = { ...props, ...o };
    // A new element: Live re-renders with the new props.
    act(() => root.render(<Live key="live" />));
  };
  draw();
}
const href = (it: Item) => `?item=${it.key}`;
const quickAdd = async () => null;
const sortChange = () => {};

const cell = (n: number, col: SheetColumnId) => document.querySelector<HTMLElement>(`[data-item-id="i${n}"] [data-sheet-cell="${col}"]`)!;
const editor = () => document.querySelector<HTMLElement>("[data-sheet-editor]");
const label = () => editor()?.getAttribute("aria-label") ?? null;
const input = () => editor()!.querySelector<HTMLInputElement>("input")!;
const focused = () => {
  const el = document.activeElement as HTMLElement;
  return [el.closest("[data-item-id]")?.getAttribute("data-item-id") ?? null, el.getAttribute("data-sheet-cell")];
};
const requests = () => mocks.apiFetch.mock.calls.map(([path, init]) => [init.method, path, init.json]);
const live = () => host.querySelector("[data-sheet-live]")!.textContent!.trim();

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}
async function open(n: number, col: SheetColumnId) {
  act(() => cell(n, col).focus());
  await press("Enter");
}
function type(value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Someone else's change, as the socket delivers it. */
const remote = (n: number, over: Partial<Item>, actor = "u2") => {
  const next = { ...server.get(`i${n}`)!, ...over, version: server.get(`i${n}`)!.version + 1 };
  server.set(next.id, next);
  act(() => sync.onEvent({ seq: ++seq, type: "item.updated", entity_id: next.id, version: next.version, actor_user_id: actor, client_mutation_id: null, payload: next } as never));
};

test("Enter saves and moves down; Tab saves and opens the next cell; Shift+Tab the previous; Esc cancels without a request", async () => {
  mount([item(1), item(2), item(3)]);
  await open(1, "title");
  expect(label()).toBe("Ubah Judul · BIL-1");
  expect(document.activeElement).toBe(input());
  expect(input().value).toBe("Task 1");
  type("Satu");
  await press("Enter");
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i2", "title"]);
  expect(cell(1, "title").textContent).toBe("Satu");

  await press("F2");
  type("Dua");
  await press("Tab");
  expect(label()).toBe("Ubah Status · BIL-2");
  expect(cell(2, "title").textContent).toBe("Dua");
  await press("Tab", { shiftKey: true });
  expect(label()).toBe("Ubah Judul · BIL-2");
  type("Tidak jadi");
  await press("Escape");
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i2", "title"]);
  expect(cell(2, "title").textContent).toBe("Dua");
  expect(requests()).toEqual([
    ["PATCH", "/api/items/i1", { title: "Satu" }],
    ["PATCH", "/api/items/i2", { title: "Dua" }],
  ]);
  // The last editable cell of the row: Tab saves and stays there.
  await open(1, "modules");
  await press("Tab");
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i1", "modules"]);
});

test("only the edited field is in the PATCH body", async () => {
  mount([item(1, { assignee_ids: ["u1"], due_date: "2026-12-30" })]);
  const choose = async (col: SheetColumnId, option: string) => {
    await open(1, col);
    const o = [...editor()!.querySelectorAll<HTMLElement>('[role="option"]')].find((e) => e.textContent!.includes(option))!;
    await act(async () => o.click());
  };
  await choose("priority", "Tinggi");
  expect(editor()).toBeNull(); // a single choice saves at once
  expect(focused()).toEqual(["i1", "priority"]);
  await choose("type", "Bug");
  await choose("cycle", "Sprint 12");
  for (const [col, option] of [["assignees", "Budi"], ["labels", "Laporan"], ["modules", "Stok"]] as const) {
    await choose(col, option);
    expect(editor()).not.toBeNull(); // several can be ticked
    await press("Enter");
  }
  for (const [col, value] of [["start", "2026-12-20"], ["due", "2026-12-22"], ["estimate", "5"]] as const) {
    await open(1, col);
    type(value);
    await press("Enter");
  }
  expect(requests().map((r) => r[2])).toEqual([
    { priority: "high" },
    { type: "bug" },
    { cycle_id: "c1" },
    { assignee_ids: ["u1", "u2"] },
    { label_ids: ["l3"] },
    { module_ids: ["m2"] },
    { start_date: "2026-12-20" },
    { due_date: "2026-12-22" },
    { estimate_points: 5 },
  ]);
  // Emptied: null. Unchanged: no request.
  mocks.apiFetch.mockClear();
  await open(1, "due");
  type("");
  await press("Enter");
  await open(1, "estimate");
  await press("Enter");
  expect(requests().map((r) => r[2])).toEqual([{ due_date: null }]);
});

test("status edit calls move(), never PATCH status_id", async () => {
  const asked: string[] = [];
  const interceptor: DropInterceptor = async (_it, to) => {
    asked.push(to.id);
    return to.category === "awaiting_confirmation" ? null : {};
  };
  mount([item(1), item(2)], { dropInterceptor: interceptor });
  await open(1, "status");
  await press("ArrowDown");
  await press("Enter");
  expect(asked).toEqual(["s-doing"]);
  expect(requests()).toEqual([["POST", "/api/items/i1/move", expect.objectContaining({ status_id: "s-doing" })]]);
  expect(cell(1, "status").textContent).toBe("In Progress");
  expect(live()).toBe("Status BIL-1 disimpan.");
  // A status with a workflow dialog: no next editor under the dialog; cancelled there, nothing is sent.
  await open(2, "status");
  await press("End");
  await press("Tab");
  expect(asked).toEqual(["s-doing", "s-wait"]);
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i2", "status"]);
  expect(requests().length).toBe(1);
  expect(cell(2, "status").textContent).toBe("To Do");
  expect(getSnackbar()).toBeNull();
});

test("a remote change to the field under edit keeps the draft and shows the note with the actor's name", async () => {
  mount([item(1), item(2)]);
  await open(1, "title");
  type("Versi saya");
  // Another field, another task: no note.
  remote(1, { priority: "high" });
  remote(2, { title: "Lain" });
  expect(editor()!.textContent).not.toContain("mengubah");
  remote(1, { title: "Versi Budi" });
  expect(input().value).toBe("Versi saya");
  expect(document.activeElement).toBe(input());
  expect(editor()!.textContent).toContain("Budi baru saja mengubah isian ini. Simpan untuk menimpanya, atau Esc untuk memakai nilai baru.");
  expect(cell(1, "title").textContent).toBe("Versi Budi");
  await press("Escape");
  expect(cell(1, "title").textContent).toBe("Versi Budi");
  expect(requests()).toEqual([]);

  await open(1, "title");
  type("Versi saya");
  remote(1, { title: "Versi lain" }, "u9");
  expect(editor()!.textContent).toContain("Seseorang baru saja mengubah isian ini.");
  await press("Enter");
  expect(requests()).toEqual([["PATCH", "/api/items/i1", { title: "Versi saya" }]]);
});

test("a save never undoes an assignee, label or module someone else added or removed meanwhile", async () => {
  mount([item(1, { assignee_ids: ["u1", "u2"], module_ids: ["m1", "gone"] })]);
  await open(1, "assignees");
  const option = (name: string) => [...editor()!.querySelectorAll<HTMLElement>('[role="option"]')].find((e) => e.textContent!.includes(name))!;
  act(() => option("Ani").click()); // untick Ani
  remote(1, { assignee_ids: ["u1", "u3"] }); // Budi left, Citra joined
  expect(editor()!.textContent).toContain("Budi baru saja mengubah isian ini. Pilihan Anda akan digabung dengan perubahannya.");
  expect(["Ani", "Budi", "Citra"].map((n) => option(n).getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
  await press("Enter");
  expect(requests()).toEqual([["PATCH", "/api/items/i1", { assignee_ids: ["u3"] }]]);
  // A module deleted meanwhile is dropped: the api would refuse it.
  mocks.apiFetch.mockClear();
  await open(1, "modules");
  act(() => option("Stok").click());
  await press("Enter");
  expect(requests()).toEqual([["PATCH", "/api/items/i1", { module_ids: ["m1", "m2"] }]]);
});

test("a failed save restores the server value and shows 'Perubahan tidak tersimpan: …'", async () => {
  mount([item(1), item(2)]);
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "invalid_title", "Judul harus 1–300 karakter"));
  await open(1, "title");
  type("Ditolak");
  await press("Enter");
  expect(cell(1, "title").textContent).toBe("Task 1");
  expect(getSnackbar()?.text).toBe("Perubahan tidak tersimpan: Judul harus 1–300 karakter");
  expect(live()).toBe("");
  expect(focused()).toEqual(["i2", "title"]);
  // The same for a status.
  dismissSnackbar();
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(409, "item_archived", "Task ini sudah diarsipkan."));
  await open(1, "status");
  await press("ArrowDown");
  await press("Enter");
  expect(cell(1, "status").textContent).toBe("To Do");
  expect(getSnackbar()?.text).toBe("Perubahan tidak tersimpan: Task ini sudah diarsipkan.");
});

test("a row removed remotely while its editor is open closes the editor and keeps focus in the grid", async () => {
  mount([item(1), item(2), item(3)]);
  await open(2, "title");
  act(() => sync.applyOptimistic("x1", removeItem("i2")));
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i3", "title"]);
  expect(getSnackbar()).toBeNull(); // nothing was typed
  // With something typed the loss is said.
  await press("Enter");
  type("Ketikan");
  act(() => sync.applyOptimistic("x2", removeItem("i3")));
  expect(editor()).toBeNull();
  expect(focused()).toEqual(["i1", "title"]);
  expect(getSnackbar()?.text).toBe("Perubahan tidak tersimpan: BIL-3 sudah dihapus atau diarsipkan.");
  expect(requests()).toEqual([]);
});

test("estimate 101 → 'Estimasi harus angka 0–100.' and no request", async () => {
  mount([item(1, { start_date: "2026-12-20" })]);
  await open(1, "estimate");
  type("101");
  await press("Enter");
  expect(editor()!.querySelector('[role="alert"]')!.textContent).toBe("Estimasi harus angka 0–100.");
  expect(input().getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(input());
  type("10");
  expect(editor()!.querySelector('[role="alert"]')).toBeNull();
  await press("Escape");
  // The other checks of the panel, before anything is sent: an empty title, a due date before the start.
  await open(1, "title");
  type("   ");
  await press("Enter");
  expect(editor()!.querySelector('[role="alert"]')!.textContent).toBe("Judul harus 1–300 karakter");
  await press("Escape");
  await open(1, "due");
  type("2026-12-19");
  await press("Enter");
  expect(editor()!.querySelector('[role="alert"]')!.textContent).toBe("Tanggal mulai harus sebelum atau sama dengan tenggat.");
  expect(requests()).toEqual([]);
});

test("due edit announces 'Tenggat BIL-142 dipindah ke Sel, 22 Des.'", async () => {
  mount([item(142)]);
  await open(142, "due");
  type("2026-12-22");
  await press("Enter");
  expect(live()).toBe("Tenggat BIL-142 dipindah ke Sel, 22 Des.");
  await open(142, "start");
  type("2026-12-21");
  await press("Enter");
  expect(live()).toBe("Tanggal mulai BIL-142 dipindah ke Sen, 21 Des.");
  await open(142, "due");
  type("");
  await press("Enter");
  expect(live()).toBe("Tenggat BIL-142 dikosongkan.");
  await open(142, "estimate");
  type("3");
  await press("Enter");
  expect(live()).toBe("Estimasi BIL-142 disimpan.");
});

test("a re-sort or a filter under an open editor keeps the draft; 'down' is the row below in the order on screen", async () => {
  mount([item(1, { title: "A" }), item(2, { title: "B" }), item(3, { title: "C" })], { sort: { key: "title", dir: "asc" } });
  // Saving the sorted column moves the row to the end; the focus goes to B, which was below it.
  await open(1, "title");
  type("Z");
  await press("Enter");
  expect(focused()).toEqual(["i2", "title"]);
  // Re-sorted by someone else while open: below means below now.
  await press("Enter");
  type("B2");
  remote(3, { title: "A0" });
  expect(input().value).toBe("B2");
  await press("Enter");
  expect(focused()).toEqual(["i1", "title"]);

  // Filtered away: the editor stays, names its task, and the save still goes through.
  await open(2, "title");
  type("B3");
  const all = sync.getState().items;
  setProps({ items: new Map([...all].filter(([id]) => id !== "i2")), filtered: true });
  expect(cell(2, "title")).toBeNull();
  expect(input().value).toBe("B3");
  expect(document.activeElement).toBe(input());
  expect(editor()!.textContent).toContain("BIL-2 · Judul");
  await press("Enter");
  expect(requests().at(-1)).toEqual(["PATCH", "/api/items/i2", { title: "B3" }]);
  expect(focused()[1]).toBe("title");
});

test("read-only project, a task still being created and Kode have no editor", async () => {
  mount([item(1), item(2, { id: "tmp-1" })]);
  act(() => document.querySelector<HTMLElement>('[data-item-id="tmp-1"] [data-sheet-cell="title"]')!.focus());
  await press("Enter");
  expect(editor()).toBeNull();
  act(() => cell(1, "parent").focus());
  await press("F2");
  expect(editor()).toBeNull();
  expect(cell(1, "parent").getAttribute("aria-readonly")).toBe("true");
  // Archived while an editor is open.
  await open(1, "title");
  type("Ketikan");
  setProps({ readOnly: true });
  expect(editor()).toBeNull();
  expect(getSnackbar()?.text).toBe("Perubahan tidak tersimpan: proyek ini sudah diarsipkan.");
  await open(1, "title");
  expect(editor()).toBeNull();
  expect(document.querySelector('[role="grid"]')!.getAttribute("aria-readonly")).toBe("true");
});

test("Enter during an IME composition, or held down, does not save", async () => {
  mount([item(1), item(2)]);
  await open(1, "title");
  type("日本");
  await press("Enter", { isComposing: true });
  await press("Enter", { keyCode: 229 } as KeyboardEventInit);
  await press("Enter", { repeat: true });
  expect(input().value).toBe("日本");
  expect(requests()).toEqual([]);
});

test("with an editor open and typed in, no row renders; a saved cell renders its own row", async () => {
  mount(Array.from({ length: 40 }, (_, i) => item(i + 1)));
  await open(3, "title");
  mocks.rendered.length = 0;
  type("a");
  type("ab");
  expect(mocks.rendered).toEqual([]);
  remote(9, { title: "x" });
  expect(mocks.rendered).toEqual(["BIL-9"]);
  mocks.rendered.length = 0;
  await press("Enter");
  expect(new Set(mocks.rendered)).toEqual(new Set(["BIL-3", "BIL-4"]));
});

test("a second edit of the same field waits for the first answer", async () => {
  mount([item(1), item(2)]);
  let answer!: (it: Item) => void;
  mocks.apiFetch.mockImplementationOnce(() => new Promise<Item>((r) => (answer = r)));
  await open(1, "title");
  type("Pertama");
  await press("Enter");
  await open(1, "title");
  type("Kedua");
  await press("Enter");
  expect(requests().length).toBe(1);
  expect(input().value).toBe("Kedua");
  // Another field does not wait.
  server.set("i1", { ...server.get("i1")!, title: "Pertama", version: 2 });
  await act(async () => answer(server.get("i1")!));
  expect(requests().map((r) => r[2])).toEqual([{ title: "Pertama" }, { title: "Kedua" }]);
  expect(editor()).toBeNull();
  expect(cell(1, "title").textContent).toBe("Kedua");
});

test("a click elsewhere or leaving Tabel saves what was typed; a highlighted choice is dropped", async () => {
  mount([item(1), item(2), item(3)]);
  const down = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
  await open(1, "title");
  type("Diketik");
  await down(document.body);
  expect(editor()).toBeNull();
  expect(requests()).toEqual([["PATCH", "/api/items/i1", { title: "Diketik" }]]);
  // Invalid: it stays, with the reason.
  await open(2, "estimate");
  type("500");
  await down(document.body);
  expect(editor()!.querySelector('[role="alert"]')!.textContent).toContain("0–100");
  // Another cell does not open over it: back to what is to be fixed.
  await open(3, "title");
  expect(label()).toBe("Ubah Estimasi · BIL-2");
  expect(document.activeElement).toBe(input());
  await press("Escape");
  await open(2, "priority");
  await press("ArrowDown");
  await down(document.body);
  expect(editor()).toBeNull();
  await open(3, "title");
  type("Sebelum pindah");
  await act(async () => root.render(null));
  expect(requests().slice(1)).toEqual([["PATCH", "/api/items/i3", { title: "Sebelum pindah" }]]);
});

test("multi-select: typing finds, Enter takes the match, then Enter saves; Space ticks", async () => {
  mount([item(1), item(2)]);
  await open(1, "assignees");
  type("cit");
  await press("Enter");
  expect(editor()).not.toBeNull();
  expect(input().value).toBe("");
  await press("ArrowDown");
  await press(" ");
  await press("Enter");
  expect(requests()).toEqual([["PATCH", "/api/items/i1", { assignee_ids: ["u3", "u1"] }]]);
  expect(focused()).toEqual(["i2", "assignees"]);
});

// --- fix round 1

/** The next request stays unanswered until the returned function is called (the server's answer, or an error). */
function holdRequest() {
  let resolve!: (it: Item) => void;
  let reject!: (e: unknown) => void;
  mocks.apiFetch.mockImplementationOnce((path: string, init: { json: Partial<Item> }) => {
    const id = /items\/([^/]+)/.exec(path)![1];
    const next = { ...server.get(id)!, ...init.json, version: server.get(id)!.version + 1 };
    return new Promise<Item>((res, rej) => {
      resolve = () => {
        server.set(id, next);
        res(next);
      };
      reject = rej;
    });
  });
  return { answer: () => act(async () => resolve(undefined as never)), fail: (e: unknown) => act(async () => reject(e)) };
}
const bodies = () => requests().map((r) => r[2]);
const phone = () => {
  window.matchMedia = ((q: string) => ({ matches: /max-width|hover: none/.test(q), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
};

test("an untouched editor follows the live value, and saving it sends nothing", async () => {
  mount([item(1, { estimate_points: 5 }), item(2)]);
  await open(1, "title");
  remote(1, { title: "Versi Budi" });
  expect(input().value).toBe("Versi Budi");
  expect(editor()!.textContent).not.toContain("mengubah"); // nothing of the user's to overwrite
  await press("Tab");
  expect(label()).toBe("Ubah Status · BIL-1");
  remote(1, { status_id: "s-doing" });
  await press("Tab");
  expect(label()).toBe("Ubah Prioritas · BIL-1");
  await press("Escape");
  expect(requests()).toEqual([]);
  expect(cell(1, "title").textContent).toBe("Versi Budi");
  expect(cell(1, "status").textContent).toBe("In Progress");
  // The number stays selected: what is typed replaces the new value too.
  await open(1, "estimate");
  remote(1, { estimate_points: 13 });
  expect(input().value).toBe("13");
  expect([input().selectionStart, input().selectionEnd]).toEqual([0, 2]);
});

test("a save that waits for an earlier one belongs to its own opening: Esc and a new opening are never saved by it", async () => {
  mount([item(1), item(2)]);
  const first = holdRequest();
  await open(1, "title");
  type("A");
  await press("Enter");
  await open(1, "title");
  type("B");
  await press("Enter"); // waits for A
  await press("Escape");
  await open(1, "title");
  type("C setengah");
  await first.answer();
  expect(label()).toBe("Ubah Judul · BIL-1");
  expect(input().value).toBe("C setengah");
  expect(bodies()).toEqual([{ title: "A" }]);
});

test("a click elsewhere while a save waits: it is sent in turn and the focus stays where the user put it", async () => {
  mount([item(1), item(2)]);
  const first = holdRequest();
  await open(1, "title");
  type("A");
  await press("Enter");
  await open(1, "title");
  type("B");
  await press("Enter");
  const other = document.body.appendChild(document.createElement("button"));
  await act(async () => {
    other.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    other.focus();
  });
  expect(bodies()).toEqual([{ title: "A" }]);
  await first.answer();
  expect(bodies()).toEqual([{ title: "A" }, { title: "B" }]);
  expect(editor()).toBeNull();
  expect(document.activeElement).toBe(other);
});

test("leaving Tabel while a save waits still sends it, once and after the first", async () => {
  mount([item(1), item(2)]);
  const first = holdRequest();
  await open(1, "title");
  type("A");
  await press("Enter");
  await open(1, "title");
  type("B");
  await press("Enter");
  await act(async () => root.render(null));
  expect(bodies()).toEqual([{ title: "A" }]);
  await first.answer();
  expect(bodies()).toEqual([{ title: "A" }, { title: "B" }]);
});

test("Tanggal mulai and Tenggat of one task wait for each other: the api checks them together", async () => {
  mount([item(1, { start_date: "2026-12-10", due_date: "2026-12-12" }), item(2)]);
  const due = holdRequest();
  await open(1, "due");
  type("2026-12-25");
  await press("Enter");
  await open(1, "start");
  type("2026-12-20");
  await press("Enter");
  expect(bodies()).toEqual([{ due_date: "2026-12-25" }]);
  await due.answer();
  expect(bodies()).toEqual([{ due_date: "2026-12-25" }, { start_date: "2026-12-20" }]);
  // The first one refused: the second is checked against the dates that are left.
  const start = holdRequest();
  await open(1, "start");
  type("2026-12-01");
  await press("Enter");
  await open(1, "due");
  type("2026-12-05");
  await press("Enter");
  await start.fail(new ApiError(422, "invalid_dates", "Ditolak"));
  expect(editor()!.querySelector('[role="alert"]')!.textContent).toBe("Tanggal mulai harus sebelum atau sama dengan tenggat.");
  expect(requests().length).toBe(3);
});

test("phones: the note names the sheet's own ways out, never Esc", async () => {
  phone();
  mount([item(1), item(2)]);
  const tap = (col: SheetColumnId) => act(async () => cell(1, col).click());
  await tap("title");
  expect(label()).toBeNull(); // a dialog, named by its title
  type("Versi saya");
  remote(1, { title: "Versi Budi" });
  expect(editor()!.textContent).toContain("Budi baru saja mengubah isian ini. Simpan untuk menimpanya, atau Batal untuk memakai nilai baru.");
  await press("Escape");
  await tap("priority");
  await press("ArrowDown"); // only a keyboard can highlight without choosing
  remote(1, { priority: "high" });
  expect(editor()!.textContent).toContain("Budi baru saja mengubah isian ini. Pilih untuk menimpanya, atau tutup untuk memakai nilai baru.");
  expect(editor()!.textContent).not.toContain("Esc");
});

test("the note blames nobody for this tab's own save being undone after someone changed another field", async () => {
  mount([item(1), item(2)]);
  const first = holdRequest();
  await open(1, "title");
  type("A");
  await press("Enter");
  await open(1, "title");
  type("B");
  remote(1, { priority: "high" });
  await first.fail(new ApiError(422, "invalid_title", "Ditolak"));
  expect(cell(1, "title").textContent).toBe("Task 1");
  expect(editor()!.textContent).not.toContain("mengubah");
});

test("the check mark stays on the saved choice while the arrows move the highlight", async () => {
  mount([item(1, { priority: "low" })]);
  await open(1, "priority");
  const checked = () => [...editor()!.querySelectorAll('[role="option"]')].filter((o) => o.querySelector("svg")).map((o) => o.textContent);
  const selected = () => [...editor()!.querySelectorAll('[role="option"][aria-selected="true"]')].map((o) => o.textContent);
  const highlighted = () => document.getElementById(document.activeElement!.getAttribute("aria-activedescendant")!)!.textContent;
  expect([checked(), selected(), highlighted()]).toEqual([["Rendah"], ["Rendah"], "Rendah"]);
  await press("ArrowDown");
  expect([checked(), selected(), highlighted()]).toEqual([["Rendah"], ["Rendah"], "Sedang"]);
  await press("Enter");
  expect(bodies()).toEqual([{ priority: "medium" }]);
});

test("only cells that can be edited here carry the pencil", async () => {
  mount([item(1), item(2, { id: "tmp-1" })]);
  const pencils = () => [...document.querySelectorAll<HTMLElement>("[data-sheet-cell]")].filter((c) => c.querySelector("svg.lucide-pencil")).map((c) => `${c.closest("[data-item-id]")!.getAttribute("data-item-id")} ${c.dataset.sheetCell}`);
  expect(pencils()).toEqual(SHEET_COLUMNS.filter((c) => c.editable).map((c) => `i1 ${c.id}`));
  setProps({ readOnly: true });
  expect(pencils()).toEqual([]);
});
