import { act, useSyncExternalStore, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/Tooltip";
import { ApiError } from "@/lib/api";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Status } from "@/lib/types";
import { GanttView } from "./GanttView";

// Changing dates on the timeline (spec §5.4): keys, drag, dependencies, Jadwalkan. On a real store, with the api mocked.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
interface Call {
  path: string;
  method: string;
  body: Record<string, unknown>;
  ok: (over?: Partial<Item>) => Promise<void>;
  fail: (code: string, message: string) => Promise<void>;
}
const calls = vi.hoisted(() => [] as Call[]);
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<typeof import("@/lib/api")>()),
  apiFetch: (path: string, init: { method: string; json: Record<string, unknown> }) =>
    new Promise((resolve, reject) => {
      const id = path.split("/")[3];
      calls.push({
        path, method: init.method, body: init.json,
        ok: (over) => act(async () => resolve({ ...sync.getState().items.get(id)!, ...init.json, version: ++version, ...over })),
        fail: (code, message) => act(async () => reject(new ApiError(422, code, message))),
      });
    }),
}));
vi.mock("next/link", () => ({
  default: ({ onNavigate, scroll, prefetch, ...rest }: ComponentProps<"a"> & { onNavigate?: (e: { preventDefault: () => void }) => void; scroll?: boolean; prefetch?: boolean }) => {
    void scroll;
    void prefetch;
    return (
      <a
        {...rest}
        onClick={(e) => {
          e.preventDefault();
          onNavigate?.({ preventDefault: () => {} });
        }}
      />
    );
  },
}));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const statuses: Status[] = [{ id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" }];
function item(n: number, start: string | null = null, due: string | null = null): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "s-todo", priority: "none",
    sort_key: `a${String(n).padStart(5, "0")}`, start_date: start, due_date: due, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, requesters: [], bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
  };
}

let host: HTMLDivElement;
let root: Root;
let sync: ProjectSync;
let seq = 10;
let version = 1;
const onOpen = vi.fn();
const DESKTOP = (q: string) => !q.includes("max-width");

beforeEach(() => {
  // Friday 11 Des 2026 in WIB.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.parse("2026-12-11T03:00:00Z") });
  calls.length = 0;
  seq = 10;
  onOpen.mockClear();
  dismissSnackbar();
  window.matchMedia = ((q: string) => ({ matches: DESKTOP(q), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1240);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gantt-corner") ? 240 : 1240;
  });
  // Where the scroll box is on the page; jsdom knows neither this nor pointer capture.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1240, bottom: 900, width: 1240, height: 900, x: 0, y: 0, toJSON: () => "" });
  HTMLElement.prototype.setPointerCapture = () => {};
  document.elementFromPoint = () => null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.runOnlyPendingTimers(); // the last drag's click guard
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function open(list: Item[], over: { readOnly?: boolean } = {}) {
  sync = new ProjectSync("p1", "u1");
  sync.setSnapshot({ project, statuses, members: [], labels: [], items: list, relations: [], cycles: [], modules: [], seq, protocol: 3 });
  function Live() {
    const s = useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
    return (
      <GanttView
        project={project} sync={sync} statuses={s.statuses} items={s.items} allItems={s.items} relations={s.relations} members={s.members} zoom="day" onZoomChange={() => {}}
        hrefFor={(it) => `?item=${it.key}`} onOpen={onOpen} onQuickAdd={async () => null} quickAddDisabled={false} {...over}
      />
    );
  }
  act(() =>
    root.render(
      <TooltipProvider>
        <Live />
      </TooltipProvider>,
    ),
  );
}
const bar = (n: number) => host.querySelector<HTMLElement>(`[data-gantt-bar="i${n}"]`)!;
const live = () => host.querySelector("[data-gantt-live]")!.textContent!.trim();
const snackbar = () => getSnackbar()?.text;
const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => void document.activeElement!.dispatchEvent(e));
  return e;
};
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
/** Someone else's change. */
const remote = (n: number, over: Partial<Item>, type = "item.updated") =>
  act(() => sync.onEvent({ seq: ++seq, type, entity_id: `i${n}`, version: ++version, actor_user_id: "u2", client_mutation_id: null, payload: { ...sync.getState().items.get(`i${n}`)!, ...over, version } } as never));
const dates = (start_date: string | null, due_date: string | null) => ({ start_date, due_date });

describe("keyboard", () => {
  test("keyboard: Shift+→ ×3 then 600 ms → exactly one PATCH {start_date, due_date} with due +3", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    const width = parseFloat(bar(1).style.width);
    act(() => bar(1).focus());
    for (let i = 0; i < 3; i++) expect(press("ArrowRight", { shiftKey: true }).defaultPrevented).toBe(true);
    // On screen at once, not sent yet, not announced yet.
    expect(parseFloat(bar(1).style.width)).toBe(width + 3 * 32);
    expect(bar(1).textContent).toContain("BIL-1 · 15–25 Des · 11 hari");
    wait(599);
    expect(calls).toHaveLength(0);
    wait(1);
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([["PATCH", "/api/items/i1", dates("2026-12-15", "2026-12-25")]]);
    expect(live()).toBe("");
    await calls[0].ok();
    expect(live()).toBe("BIL-1: 15–25 Des");
    expect(bar(1).getAttribute("aria-label")).toBe("BIL-1 Task 1, 15–25 Des, 11 hari");
    wait(5000);
    expect(calls).toHaveLength(1);
  });

  test("keyboard: '[' and ']' change only the start date", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    act(() => bar(1).focus());
    press("[");
    press("[");
    wait(600);
    expect(calls[0].body).toEqual(dates("2026-12-13", "2026-12-22"));
    await calls[0].ok();
    press("]");
    wait(600);
    expect(calls[1].body).toEqual(dates("2026-12-14", "2026-12-22"));
    // With AltGr, as on a German keyboard.
    await calls[1].ok();
    press("]", { ctrlKey: true, altKey: true, modifierAltGraph: true });
    wait(600);
    expect(calls[2].body).toEqual(dates("2026-12-15", "2026-12-22"));
  });

  test("a waiting change is sent before the focus moves on and before the panel opens; Esc drops it; back where it was sends nothing", () => {
    open([item(1, "2026-12-15", "2026-12-22"), item(2, "2026-12-16", "2026-12-22")]);
    act(() => bar(1).focus());
    press("ArrowLeft");
    press("ArrowDown");
    expect(calls.map((c) => c.body)).toEqual([dates("2026-12-14", "2026-12-21")]);
    expect(document.activeElement).toBe(bar(2));
    press("ArrowLeft");
    press("Enter");
    expect(calls[1].body).toEqual(dates("2026-12-15", "2026-12-21"));
    act(() => bar(1).focus());
    press("ArrowRight", { shiftKey: true });
    expect(press("Escape").defaultPrevented).toBe(true);
    wait(1000);
    press("ArrowRight", { shiftKey: true });
    press("ArrowLeft", { shiftKey: true });
    wait(1000);
    expect(calls).toHaveLength(2);
    // Nothing waiting: Esc is somebody else's.
    expect(press("Escape").defaultPrevented).toBe(false);
  });

  test("a second change waits for the first one's answer; only the last is sent and heard", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    act(() => bar(1).focus());
    press("ArrowRight");
    wait(600);
    press("ArrowRight");
    wait(600);
    press("ArrowRight");
    wait(600);
    expect(calls).toHaveLength(1);
    expect(bar(1).textContent).toContain("18–25 Des");
    await calls[0].ok();
    expect(calls.map((c) => c.body)).toEqual([dates("2026-12-16", "2026-12-23"), dates("2026-12-18", "2026-12-25")]);
    expect(live()).toBe("");
    await calls[1].ok();
    expect(live()).toBe("BIL-1: 18–25 Des");
  });

  test("a failed save takes the bar and the waiting change back and says why", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    act(() => bar(1).focus());
    press("ArrowRight");
    wait(600);
    press("ArrowRight");
    wait(600);
    await calls[0].fail("invalid_dates", "Tanggal mulai harus sebelum atau sama dengan tenggat.");
    expect(calls).toHaveLength(1);
    expect(snackbar()).toBe("Tanggal mulai harus sebelum atau sama dengan tenggat.");
    expect(bar(1).getAttribute("aria-label")).toContain("15–22 Des");
    expect(bar(1).textContent).toContain("BIL-1 Task 1");
    expect(live()).toBe("");
  });

  test("a colleague's change while one is saved and one waits: the waiting one is dropped, not sent over it", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    act(() => bar(1).focus());
    press("ArrowRight");
    wait(600);
    press("ArrowRight");
    wait(600);
    const mine = ++version; // the server took mine first, then theirs
    remote(1, { start_date: "2026-12-01", due_date: "2026-12-02" });
    await calls[0].ok({ version: mine });
    expect(calls).toHaveLength(1);
    expect(snackbar()).toBe("BIL-1 baru saja diubah orang lain. Perubahan jadwal Anda dibatalkan.");
    expect(bar(1).getAttribute("aria-label")).toContain("1–2 Des");
  });

  test("new dates that move the row: it is scrolled back into view and keeps the focus", () => {
    open([item(1, "2026-12-15", "2026-12-22"), ...Array.from({ length: 100 }, (_, i) => item(i + 2, "2026-12-16", "2026-12-22"))]);
    act(() => bar(1).focus());
    press("ArrowRight");
    press("ArrowRight");
    wait(600);
    expect(host.querySelector('[data-item-id="i1"]')!.getAttribute("aria-rowindex")).toBe("101");
    expect(document.activeElement).toBe(bar(1));
    expect(host.querySelector("[data-gantt-scroller]")!.scrollTop).toBe(101 * 40 - (900 - 74));
  });

  test("a colleague's new dates or removal during the 600 ms win", () => {
    open([item(1, "2026-12-15", "2026-12-22"), item(2, "2026-12-15", "2026-12-22")]);
    act(() => bar(1).focus());
    press("ArrowRight");
    remote(1, { title: "Judul baru" }); // not the dates: goes on
    expect(bar(1).textContent).toContain("16–23 Des");
    remote(1, { due_date: "2026-12-30" });
    expect(snackbar()).toBe("BIL-1 baru saja diubah orang lain. Perubahan jadwal Anda dibatalkan.");
    expect(bar(1).textContent).toContain("BIL-1 Judul baru");
    act(() => bar(2).focus());
    press("ArrowRight");
    remote(2, {}, "item.deleted");
    wait(1000);
    expect(calls).toHaveLength(0);
  });

  test("an archived project and touch: the keys change nothing and the hint does not offer them", () => {
    open([item(1, "2026-12-15", "2026-12-22")], { readOnly: true });
    act(() => bar(1).focus());
    expect(press("ArrowRight").defaultPrevented).toBe(false);
    wait(1000);
    expect(calls).toHaveLength(0);
    expect(host.querySelector("[data-drag]")).toBeNull();
    expect(document.getElementById(bar(1).getAttribute("aria-describedby")!)!.textContent).toBe("↑/↓ pindah task, Enter buka task");
  });

  test("the hint names the keys and where dependencies are made", () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    const hint = document.getElementById(bar(1).getAttribute("aria-describedby")!)!.textContent;
    expect(hint).toContain("←/→ geser, Shift+←/→ ubah tenggat, [ ] ubah tanggal mulai, Enter buka task");
    expect(hint).toContain("Dependensi ditambah di panel task, bagian Relasi");
  });
});

describe("drag", () => {
  const pointer = (type: string, el: EventTarget, x: number, init: PointerEventInit = {}) =>
    act(() => void el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, pointerType: "mouse", clientX: x, clientY: 100, ...init })));
  const grid = () => host.querySelector<HTMLElement>('[role="grid"]')!;
  const part = (n: number, drag: string) => bar(n).querySelector<HTMLElement>(`[data-drag="${drag}"]`)!;

  test("the body moves both dates, the ends one; one PATCH on release; the click after it opens nothing, a plain click does", async () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    const x = parseFloat(bar(1).style.left);
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 602); // still a click
    expect(grid().dataset.dragging).toBeUndefined();
    pointer("pointermove", window, 600 + 2 * 32 + 10);
    expect(parseFloat(bar(1).style.left)).toBe(x + 64);
    expect(bar(1).textContent).toContain("17–24 Des · 8 hari");
    expect(calls).toHaveLength(0);
    pointer("pointerup", window, 600 + 2 * 32 + 10);
    act(() => bar(1).click());
    expect(onOpen).not.toHaveBeenCalled();
    expect(calls.map((c) => c.body)).toEqual([dates("2026-12-17", "2026-12-24")]);
    await calls[0].ok();
    expect(live()).toBe("BIL-1: 17–24 Des");
    wait(0);
    act(() => bar(1).click());
    expect(onOpen).toHaveBeenCalledTimes(1);

    pointer("pointerdown", part(1, "end"), 600);
    pointer("pointermove", window, 600 - 64);
    pointer("pointerup", window, 600 - 64);
    expect(calls[1].body).toEqual(dates("2026-12-17", "2026-12-22"));
    await calls[1].ok();
    pointer("pointerdown", part(1, "start"), 600);
    pointer("pointermove", window, 600 - 32);
    pointer("pointerup", window, 600 - 32);
    expect(calls[2].body).toEqual(dates("2026-12-16", "2026-12-22"));
  });

  test("Esc, a lost pointer and a press with another button or the finger change nothing", () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    const x = bar(1).style.left;
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 700);
    expect(bar(1).style.left).not.toBe(x);
    press("Escape");
    expect(bar(1).style.left).toBe(x);
    pointer("pointermove", window, 800);
    pointer("pointerup", window, 800);
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 700);
    pointer("lostpointercapture", grid(), 700);
    expect(bar(1).style.left).toBe(x);
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 700);
    pointer("pointercancel", window, 700);
    for (const init of [{ button: 2 }, { pointerType: "touch" }, { ctrlKey: true }]) {
      pointer("pointerdown", bar(1), 600, init);
      pointer("pointermove", window, 700, init);
      pointer("pointerup", window, 700, init);
    }
    expect(bar(1).style.left).toBe(x);
    expect(calls).toHaveLength(0);
    expect(snackbar()).toBeUndefined();
  });

  test("a colleague changes or removes the task mid-drag: it ends, says so and sends no old date", () => {
    open([item(1, "2026-12-15", "2026-12-22"), item(2, "2026-12-15", "2026-12-22")]);
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 664);
    remote(1, { title: "Judul baru" });
    expect(grid().dataset.dragging).toBe("move");
    remote(1, { start_date: "2026-12-20", due_date: "2026-12-30" });
    expect(snackbar()).toBe("BIL-1 baru saja diubah orang lain. Perubahan jadwal Anda dibatalkan.");
    expect(grid().dataset.dragging).toBeUndefined();
    pointer("pointermove", window, 700);
    pointer("pointerup", window, 700);
    expect(bar(1).getAttribute("aria-label")).toContain("20–30 Des");
    pointer("pointerdown", bar(2), 600);
    pointer("pointermove", window, 664);
    remote(2, {}, "item.deleted");
    pointer("pointerup", window, 664);
    expect(bar(2)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(sync.getState().items.has("i2")).toBe(false);
  });

  test("its arrows go along with a dragged bar", () => {
    open([item(1, "2026-12-15", "2026-12-18"), item(2, "2026-12-24", "2026-12-28")]);
    act(() => sync.onEvent({ seq: ++seq, type: "relation.created", entity_id: "r1", version: 1, actor_user_id: "u2", client_mutation_id: null, payload: { id: "r1", project_id: "p1", kind: "blocks", from_item_id: "i1", to_item_id: "i2", created_at: "2026-12-10T00:00:00Z" } } as never));
    const start = () => parseFloat(host.querySelector("path[data-arrow]")!.getAttribute("d")!.slice(1));
    const x = start();
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 664);
    expect(start()).toBe(x + 64);
  });

  test("a bar dragged past the end of the timeline is not cut off", () => {
    open([item(1, "2026-12-15", "2026-12-22")]);
    const x = parseFloat(bar(1).style.left);
    pointer("pointerdown", bar(1), 600);
    pointer("pointermove", window, 600 + 40 * 32);
    expect(parseFloat(bar(1).style.width)).toBe(8 * 32);
    expect(parseFloat(bar(1).style.left)).toBe(x + 40 * 32);
  });

  test("the dot of A dropped on B: A blocks B; the api's refusal is shown", async () => {
    open([item(1, "2026-12-15", "2026-12-22"), item(2, "2026-12-24", "2026-12-28")]);
    const link = async (from: number, to: number | null) => {
      document.elementFromPoint = () => (to ? bar(to) : grid());
      pointer("pointerdown", part(from, "link"), 600);
      pointer("pointermove", window, 700);
      if (to && to !== from) expect(bar(to).querySelector("[data-link-over]")).not.toBeNull();
      expect(host.querySelector("svg[data-gantt-link] path")!.getAttribute("d")).toMatch(/^M\d/);
      await act(async () => void window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 700, clientY: 100 })));
      expect(host.querySelector("svg[data-gantt-link] path")!.getAttribute("d")).toBe("");
      expect(host.querySelector("[data-link-over]")).toBeNull();
    };
    await link(1, 2);
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([["POST", "/api/items/i1/relations", { kind: "blocks", item_id: "i2" }]]);
    await calls[0].ok();
    expect(live()).toBe("BIL-1 sekarang memblokir BIL-2.");
    await link(2, 1);
    await calls[1].fail("relation_cycle", "Relasi ini membuat lingkaran.");
    expect(snackbar()).toBe("Relasi ini membuat lingkaran.");
    await link(1, 1); // onto itself
    await link(1, null); // onto nothing
    expect(calls).toHaveLength(2);
  });
});

describe("Jadwalkan", () => {
  const button = (n: number) => [...host.querySelectorAll<HTMLElement>("[data-gantt-schedule]")].find((b) => b.getAttribute("aria-label") === `Jadwalkan BIL-${n} Task ${n}`)!;
  const unfold = () => {
    const toggle = [...host.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Belum dijadwalkan"))!;
    if (toggle.getAttribute("aria-expanded") === "false") act(() => toggle.click());
  };
  const press = (n: number) =>
    act(() => {
      button(n).focus();
      button(n).click();
    });

  test("Jadwalkan on Fri 2026-12-11 → 11–17 Des; Urungkan clears both", async () => {
    open([item(1), item(2), item(3, "2026-12-01", "2026-12-04")]);
    unfold();
    press(1);
    expect(calls[0].body).toEqual(dates("2026-12-11", "2026-12-17"));
    expect(snackbar()).toBeUndefined(); // only once it is saved
    expect(bar(1)).not.toBeNull();
    expect(document.activeElement).toBe(button(2)); // ready for the next one
    await calls[0].ok();
    expect(snackbar()).toBe("BIL-1 dijadwalkan 11–17 Des.");
    act(() => getSnackbar()!.action!.run());
    expect(calls[1].body).toEqual(dates(null, null));
    await calls[1].ok();
    expect(bar(1)).toBeNull();
    expect(button(1)).not.toBeNull();
  });

  test("Urungkan leaves dates alone that someone changed since; the last one scheduled hands the focus to its bar", async () => {
    open([item(1)]);
    unfold();
    press(1);
    expect(document.activeElement).toBe(bar(1));
    await calls[0].ok();
    const undo = getSnackbar()!.action!.run;
    remote(1, { due_date: "2026-12-30" });
    act(() => undo());
    expect(calls).toHaveLength(1);
    expect(snackbar()).toBe("Tanggal BIL-1 sudah diubah lagi, jadi tidak diurungkan.");
  });

  test("a refusal puts the task back and says why", async () => {
    open([item(1), item(2)]);
    unfold();
    press(1);
    await calls[0].fail("item_archived", "Task ini diarsipkan.");
    expect(snackbar()).toBe("Task ini diarsipkan.");
    expect(button(1)).not.toBeNull();
  });
});
