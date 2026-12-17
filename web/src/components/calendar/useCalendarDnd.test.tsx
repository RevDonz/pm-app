import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project } from "@/lib/types";
import { chipDragId, TRAY, useCalendarDnd, useDueMover, type CalendarDnd, type DueMover } from "./useCalendarDnd";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "todo", priority: "none",
    sort_key: `a${n}`, due_date: null, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let mover: DueMover;
let dnd: CalendarDnd;
let seq = 10;
const onMoved = vi.fn();
const cancels = vi.fn();

/** The api: applies the PATCH to the task it has. */
function serve(it: Item) {
  mocks.apiFetch.mockImplementation(async (_url: string, opts: { json: Partial<Item> }) => {
    it = { ...it, ...opts.json, version: it.version + 1 };
    return it;
  });
}
const bodies = () => mocks.apiFetch.mock.calls.map((c) => c[1].json);
const live = (id = "i1") => sync.getState().items.get(id)!;
const remote = (type: string, it: Item) =>
  act(() => sync.onEvent({ seq: ++seq, type, entity_id: it.id, version: it.version, actor_user_id: "u2", client_mutation_id: null, payload: it } as never));

function mount(list: Item[], readOnly = false) {
  sync = new ProjectSync("p1", "u1");
  seq = 10;
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: list, seq, protocol: 3 });
  function Probe() {
    const st = useSyncExternalStore(sync.subscribe, sync.getState);
    const m = useDueMover(sync, readOnly);
    const d = useCalendarDnd({ items: st.items, locked: st.resyncing || readOnly, moveDue: m.moveDue, onMoved });
    useEffect(() => {
      mover = m;
      dnd = d;
    });
    return null;
  }
  act(() => root.render(<Probe />));
}

beforeEach(() => {
  mocks.apiFetch.mockReset();
  onMoved.mockReset();
  cancels.mockReset();
  dismissSnackbar();
  window.addEventListener("resize", cancels);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.removeEventListener("resize", cancels);
  document.body.innerHTML = "";
});

const active = (id: string, place: "cell" | "list" | "tray" = "cell") => ({ id: chipDragId(place, id), data: { current: {} }, rect: { current: {} } });
const start = (id = "i1", place: "cell" | "list" | "tray" = "cell") => act(() => dnd.onDragStart({ active: active(id, place), activatorEvent: new MouseEvent("mousedown") } as unknown as DragStartEvent));
const end = (over: string | null, id = "i1") => act(async () => dnd.onDragEnd({ active: active(id), over: over === null ? null : { id: over } } as unknown as DragEndEvent));
const say = (kind: "onDragStart" | "onDragOver" | "onDragEnd" | "onDragCancel", over: string | null = null, id = "i1") =>
  dnd.announcements[kind]({ active: active(id), over: over === null ? null : { id: over } } as never);

test("announcements use the spec sentences", () => {
  mount([item(1, { due_date: "2026-12-20" })]);
  expect(say("onDragStart")).toBe("Mengangkat BIL-1 Task 1.");
  start();
  expect(say("onDragOver", "2026-12-22")).toBe("BIL-1 di Sel, 22 Des.");
  expect(say("onDragOver", TRAY)).toBe("BIL-1 di baki Tanpa tenggat.");
  expect(say("onDragOver")).toBeUndefined();
  expect(say("onDragCancel")).toBe("Pemindahan BIL-1 dibatalkan.");
  expect(say("onDragEnd", "2026-12-22")).toBe("Tenggat BIL-1 dipindah ke Sel, 22 Des.");
  expect(say("onDragEnd", TRAY)).toBe("Tenggat BIL-1 dihapus.");
  // Nothing is sent: nothing is claimed.
  expect(say("onDragEnd")).toBe("Pemindahan BIL-1 dibatalkan.");
  expect(say("onDragEnd", "2026-12-20")).toBe("Pemindahan BIL-1 dibatalkan.");
});

test("a drop sends one PATCH; the same day and outside send none", async () => {
  const it = item(1, { due_date: "2026-12-20", start_date: "2026-12-01" });
  mount([it]);
  serve(it);
  for (const over of ["2026-12-20", null]) {
    start();
    await end(over);
    // dnd-kit announces after the handler ran.
    expect(say("onDragEnd", over)).toBe("Pemindahan BIL-1 dibatalkan.");
  }
  expect(bodies()).toEqual([]);
  start();
  await end("2026-12-22");
  expect(bodies()).toEqual([{ due_date: "2026-12-22" }]);
  expect(say("onDragEnd", "2026-12-22")).toBe("Tenggat BIL-1 dipindah ke Sel, 22 Des.");
  expect(live().due_date).toBe("2026-12-22");
  expect(getSnackbar()).toBeNull(); // the start did not move: nothing to say
  expect(onMoved).toHaveBeenLastCalledWith("i1", "2026-12-22");
  start();
  await end(TRAY);
  expect(bodies()[1]).toEqual({ due_date: null });
  expect(live().start_date).toBe("2026-12-01");
  start("i1", "tray");
  await end(TRAY);
  expect(bodies()).toHaveLength(2);
});

test("the start date follows; Urungkan appears after the answer and sends one PATCH with both old dates", async () => {
  const it = item(1, { due_date: "2026-12-22", start_date: "2026-12-20" });
  mount([it]);
  let answer: (it: Item) => void = () => {};
  mocks.apiFetch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  start();
  await end("2026-12-18");
  expect(bodies()).toEqual([{ due_date: "2026-12-18", start_date: "2026-12-16" }]);
  expect(live().start_date).toBe("2026-12-16"); // at once on screen
  expect(getSnackbar()).toBeNull();
  const saved = { ...it, due_date: "2026-12-18", start_date: "2026-12-16", version: 2 };
  await act(async () => answer(saved));
  const snack = getSnackbar()!;
  expect(snack.text).toBe("Tanggal mulai BIL-1 ikut dipindah ke 16 Des supaya durasinya tetap.");
  expect(snack.action!.label).toBe("Urungkan");
  serve(saved);
  await act(async () => snack.action!.run());
  expect(bodies()).toHaveLength(2);
  expect(bodies()[1]).toEqual({ due_date: "2026-12-22", start_date: "2026-12-20" });
  expect([live().due_date, live().start_date]).toEqual(["2026-12-22", "2026-12-20"]);
});

test("Urungkan of a task that had no due date clears it again", async () => {
  const it = item(1, { start_date: "2026-12-20" });
  mount([it]);
  serve(it);
  start("i1", "tray");
  await end("2026-12-18");
  await act(async () => getSnackbar()!.action!.run());
  expect(bodies()[1]).toEqual({ due_date: null, start_date: "2026-12-20" });
});

test("Urungkan after someone changed a date again: nothing is sent, and it says so", async () => {
  const it = item(1, { due_date: "2026-12-22", start_date: "2026-12-20" });
  mount([it]);
  serve(it);
  start();
  await end("2026-12-18");
  const { action } = getSnackbar()!;
  remote("item.updated", { ...live(), due_date: "2026-12-30", version: 9 });
  await act(async () => action!.run());
  expect(bodies()).toHaveLength(1);
  expect(live().due_date).toBe("2026-12-30");
  expect(getSnackbar()!.text).toBe("Tanggal BIL-1 sudah diubah lagi, jadi tidak diurungkan.");
  remote("item.deleted", { id: "i1", version: 10 } as Item);
  await act(async () => action!.run());
  expect(bodies()).toHaveLength(1);
  expect(getSnackbar()!.text).toContain("BIL-1");
});

test("a colleague changes the dates during the drag: the drop works on the new ones and never brings an old one back", async () => {
  const it = item(1, { due_date: "2026-12-22", start_date: "2026-12-20" });
  mount([it]);
  const changed = { ...it, due_date: "2026-12-28", start_date: "2026-12-24", version: 5 };
  // Dropped where it was picked up: a change of mind, not a move back to the old date.
  start();
  remote("item.updated", changed);
  expect(say("onDragEnd", "2026-12-22")).toBe("Pemindahan BIL-1 dibatalkan.");
  await end("2026-12-22");
  expect(bodies()).toEqual([]);
  expect(live().due_date).toBe("2026-12-28");
  // Dropped elsewhere: the start moves by the new dates' distance (28 − 24), not the old ones'.
  mount([it]);
  serve(changed);
  start();
  remote("item.updated", changed);
  await end("2026-12-18");
  expect(bodies()).toEqual([{ due_date: "2026-12-18", start_date: "2026-12-14" }]);
});

test("the dragged task disappears: the drag is cancelled and said; a late drop sends nothing", async () => {
  const it = item(1, { due_date: "2026-12-22" });
  mount([it]);
  start();
  expect(dnd.dragged?.item.id).toBe("i1");
  remote("item.deleted", { id: "i1", version: 4 } as Item);
  expect(cancels).toHaveBeenCalledTimes(1); // dnd-kit's sensors cancel on a window resize
  expect(say("onDragCancel")).toBe("Pemindahan BIL-1 dibatalkan.");
  act(() => dnd.onDragCancel());
  expect(say("onDragCancel")).toBe("Pemindahan BIL-1 dibatalkan.");
  expect(dnd.dragged).toBeNull();
  expect(getSnackbar()!.text).toContain("BIL-1");
  await end("2026-12-24");
  expect(bodies()).toEqual([]);
});

test("losing the window cancels the drag", () => {
  mount([item(1, { due_date: "2026-12-22" })]);
  act(() => void window.dispatchEvent(new Event("blur")));
  expect(cancels).not.toHaveBeenCalled();
  start();
  act(() => void window.dispatchEvent(new Event("blur")));
  expect(cancels).toHaveBeenCalledTimes(1);
});

test("a refused save rolls back and says why; a second move waits for the first answer", async () => {
  const it = item(1, { due_date: "2026-12-22" });
  mount([it]);
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "invalid_dates", "Tanggal mulai harus sebelum atau sama dengan tenggat."));
  start();
  await end("2026-12-18");
  expect(live().due_date).toBe("2026-12-22");
  expect(getSnackbar()!.text).toBe("Perubahan tidak tersimpan: Tanggal mulai harus sebelum atau sama dengan tenggat.");

  let answer: (it: Item) => void = () => {};
  mocks.apiFetch.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  let first: Promise<unknown>;
  act(() => void (first = mover.moveDue("i1", "2026-12-18")));
  expect(mover.pending.has("i1")).toBe(true);
  await act(async () => void (await mover.moveDue("i1", "2026-12-19")));
  expect(bodies()).toHaveLength(2);
  await act(async () => {
    answer({ ...it, due_date: "2026-12-18", version: 2 });
    await first;
  });
  expect(mover.pending.size).toBe(0);
});

test("an archived project moves nothing", async () => {
  mount([item(1, { due_date: "2026-12-22" })], true);
  await act(async () => void (await mover.moveDue("i1", "2026-12-18")));
  expect(bodies()).toEqual([]);
});

test("a popover chip let go where it was picked up moves nothing: its popover covers another day", async () => {
  const it = item(1, { due_date: "2026-12-08" });
  mount([it]);
  serve(it);
  const drop = (delta: { x: number; y: number }) => act(async () => dnd.onDragEnd({ active: active("i1", "list"), over: { id: "2026-12-15" }, delta } as unknown as DragEndEvent));
  start("i1", "list");
  await drop({ x: 6, y: 4 });
  expect(bodies()).toEqual([]);
  expect(say("onDragEnd", "2026-12-15")).toBe("Pemindahan BIL-1 dibatalkan.");
  start("i1", "list");
  await drop({ x: 0, y: 80 });
  expect(bodies()).toEqual([{ due_date: "2026-12-15" }]);
});
