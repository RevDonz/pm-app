import { act, Profiler, useSyncExternalStore, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/Tooltip";
import type { GanttZoom } from "@/lib/gantt";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Relation, Status } from "@/lib/types";
import { GanttView, type GanttViewProps } from "./GanttView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/** The href of every link that rendered: a row renders two (the left panel's and the bar). */
const rendered = vi.hoisted(() => [] as string[]);
vi.mock("next/link", () => ({
  default: ({ onNavigate, scroll, prefetch, ...rest }: ComponentProps<"a"> & { onNavigate?: (e: { preventDefault: () => void }) => void; scroll?: boolean; prefetch?: boolean }) => {
    void scroll;
    void prefetch;
    rendered.push(String(rest.href));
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
const statuses: Status[] = [
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" },
  { id: "s-done", name: "Done", category: "done", position: 2, color: "#000" },
];
const members: Member[] = [{ id: "u2", name: "Budi Santoso", handle: "budi", avatar_color: "#5b4cf0", role: "member" }];

function item(n: number, start: string | null = null, due: string | null = null, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `BIL-${n}`, type: "task", title: `Task ${n}`, status_id: "s-todo", priority: "none",
    sort_key: `a${String(n).padStart(5, "0")}`, start_date: start, due_date: due, assignee_ids: [], label_ids: [], created_by: "u1", requester: null, bug: null,
    version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}
const mapOf = <T extends { id: string }>(list: T[]) => new Map(list.map((i) => [i.id, i]));
const blocks = (from: number, to: number): Relation => ({ id: `r${from}-${to}`, project_id: "p1", kind: "blocks", from_item_id: `i${from}`, to_item_id: `i${to}`, created_at: "2026-12-10T00:00:00Z" });
const arrowRuns = () => performance.getEntriesByName("pm:gantt-arrows").length;

let host: HTMLDivElement;
let root: Root;
let media: (q: string) => boolean;
let props: GanttViewProps;
/** How often React committed anything. */
let commits = 0;
const onOpen = vi.fn();
const onZoomChange = vi.fn<(z: GanttZoom) => void>();
const DESKTOP = (q: string) => !q.includes("max-width");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-12T03:00:00Z") });
  media = DESKTOP;
  onOpen.mockClear();
  onZoomChange.mockClear();
  performance.clearMeasures();
  window.matchMedia = ((q: string) => ({ matches: media(q), addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
  // jsdom lays nothing out: the scroll box is 1240 x 900, the left panel 240 wide.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1240);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-gantt-corner") ? 240 : 1240;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const show = () =>
  act(() =>
    root.render(
      <TooltipProvider>
        <Profiler id="gantt" onRender={() => void commits++}>
          <GanttView {...props} />
        </Profiler>
      </TooltipProvider>,
    ),
  );
function render(list: Item[], over: Partial<GanttViewProps> = {}) {
  props = {
    project, statuses, items: mapOf(list), allItems: mapOf(list), relations: new Map(), members, meta: new Map(), zoom: "week", onZoomChange,
    hrefFor: (it) => `?item=${it.key}`, onOpen, onQuickAdd: vi.fn(async () => null), quickAddDisabled: false,
    noMatches: <p>Tidak ada task yang cocok dengan filter.</p>,
    ...over,
  };
  show();
}
const rerender = (over: Partial<GanttViewProps>) => {
  props = { ...props, ...over };
  show();
};
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-gantt-row]")];
const bar = (n: number) => host.querySelector<HTMLElement>(`[data-gantt-bar="i${n}"]`);
const box = () => host.querySelector<HTMLElement>("[data-gantt-scroller]")!;
const scroll = (to: { left?: number; top?: number }) =>
  act(() => {
    if (to.left !== undefined) box().scrollLeft = to.left;
    if (to.top !== undefined) box().scrollTop = to.top;
    box().dispatchEvent(new Event("scroll"));
  });

test("1200 rows: at most 60 in the DOM, with their place in the whole list", () => {
  render(Array.from({ length: 1200 }, (_, i) => item(i + 1, "2026-12-10", "2026-12-20")));
  expect(rows().length).toBeLessThanOrEqual(60);
  expect(rows().length).toBeGreaterThan(20);
  expect(rows()[2].getAttribute("aria-posinset")).toBe("3");
  expect(rows()[2].getAttribute("aria-setsize")).toBe("1200");
  scroll({ top: 20_000 });
  expect(rows().length).toBeLessThanOrEqual(60);
  expect(rows().some((r) => r.getAttribute("aria-posinset") === "501")).toBe(true);
});

test("a bar carries the whole name and opens the task; conflict has its text; done and cancelled do not rely on colour", () => {
  const list = [
    item(140, "2026-12-08", "2026-12-15"),
    item(142, "2026-12-15", "2026-12-22", { title: "Ekspor PDF" }),
    item(143, null, "2026-12-22", { title: "Rilis", status_id: "s-done" }),
    item(144, "2026-12-20", null),
  ];
  render(list, { relations: mapOf([blocks(140, 142), blocks(143, 144)]) });
  expect(bar(142)!.getAttribute("aria-label")).toBe("BIL-142 Ekspor PDF, 15–22 Des, 8 hari, diblokir oleh BIL-140, bentrok: mulai sebelum tenggat BIL-140");
  expect(bar(142)!.textContent).toContain("Bentrok: mulai sebelum tenggat BIL-140");
  expect(bar(143)!.getAttribute("aria-label")).toBe("BIL-143 Rilis, tenggat Sel, 22 Des");
  // Its blocker is done (F10): no conflict, not blocked.
  expect(bar(144)!.getAttribute("aria-label")).toBe("BIL-144 Task 144, mulai Min, 20 Des, belum ada tenggat");
  expect(bar(143)!.querySelector("svg")).not.toBeNull();
  // The status is also there as text.
  expect(rows().find((r) => r.dataset.itemId === "i143")!.textContent).toContain("Status: Done");
  act(() => bar(142)!.click());
  expect(onOpen).toHaveBeenCalledWith(list[1]);
  // The drawing is decoration: two arrows, one of them a conflict.
  const svg = host.querySelector("svg[data-gantt-arrows]")!;
  expect(svg.getAttribute("aria-hidden")).toBe("true");
  expect(svg.querySelectorAll("path[data-arrow]")).toHaveLength(2);
  expect(svg.querySelectorAll('path[data-conflict="true"]')).toHaveLength(1);
});

test("a remote event renders only what changed and leaves the arrows alone", () => {
  const list = Array.from({ length: 30 }, (_, i) => item(i + 1, "2026-12-10", "2026-12-20"));
  const sync = new ProjectSync("p1", "u1");
  sync.setSnapshot({ project, statuses, members, labels: [], items: list, relations: [blocks(1, 2)], cycles: [], modules: [], seq: 10, protocol: 3 });
  render([]);
  function Live() {
    const s = useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
    // New Maps on every publish, as the store makes them.
    return <GanttView {...props} items={s.items} allItems={s.items} relations={s.relations} statuses={s.statuses} members={s.members} />;
  }
  act(() =>
    root.render(
      <TooltipProvider>
        <Live />
      </TooltipProvider>,
    ),
  );
  expect(bar(2)).not.toBeNull();
  rendered.length = 0;
  const runs = arrowRuns();
  const event = (seq: number, type: string, entity_id: string, version: number, payload: unknown) =>
    act(() => sync.onEvent({ seq, type, entity_id, version, actor_user_id: "u2", client_mutation_id: null, payload } as never));

  event(11, "comment.created", "c1", 1, { id: "c1", item_id: "i3", kind: "member", version: 1, body: null, body_text: "halo", created_at: "2026-12-12T00:00:00Z" });
  expect(rendered).toEqual([]);
  event(12, "item.updated", "i3", 2, { ...list[2], title: "Judul baru", version: 2 });
  expect(new Set(rendered)).toEqual(new Set(["?item=BIL-3"]));
  expect(bar(3)!.getAttribute("aria-label")).toContain("Judul baru");
  expect(arrowRuns()).toBe(runs);
  // New dates move the bar: now the arrows are worked out again.
  event(13, "item.updated", "i2", 2, { ...list[1], due_date: "2026-12-25", version: 2 });
  expect(arrowRuns()).toBeGreaterThan(runs);
});

test("opens on today; the date at the left edge stays when the scale changes and when the range grows to the left", () => {
  const list = [item(1, "2026-01-10", "2026-12-20"), item(2, "2026-12-12", "2027-12-20")];
  render(list);
  // Range from 3 Jan 2026; today (12 Des) is day 343, a quarter into the 1000 px beside the panel.
  expect(box().scrollLeft).toBeCloseTo(343 * 14 - 250, 0);
  scroll({ left: 100 * 14 });
  rerender({ zoom: "day" });
  expect(box().scrollLeft).toBe(100 * 32);
  rerender({ zoom: "month" });
  expect(box().scrollLeft).toBe(100 * 4);
  // Someone gives a task a start ten days earlier.
  const items = mapOf([{ ...list[0], start_date: "2025-12-31" }, list[1]]);
  rerender({ items, allItems: items });
  expect(box().scrollLeft).toBe(110 * 4);
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Hari ini")!.click());
  expect(box().scrollLeft).toBeCloseTo(353 * 4 - 250, 0);
});

test("scrolling sideways inside the drawn window renders nothing", () => {
  render([item(1, "2026-01-10", "2026-12-20"), item(2, "2026-12-12", "2027-12-20")], { relations: mapOf([blocks(1, 2)]) });
  scroll({ left: 2000 });
  const runs = arrowRuns();
  rendered.length = 0;
  scroll({ left: 2001 });
  commits = 0; // the virtualiser's own "is scrolling" is behind us
  for (let x = 2002; x < 2040; x++) scroll({ left: x });
  expect(commits).toBe(0);
  expect(rendered).toEqual([]);
  expect(arrowRuns()).toBe(runs);
  scroll({ left: 4000 });
  expect(arrowRuns()).toBeGreaterThan(runs);
});

test("Skala: radios on a desktop, a select on phones", () => {
  render([item(1, "2026-12-10", "2026-12-20")]);
  const group = host.querySelector('[role="radiogroup"]')!;
  expect(group.getAttribute("aria-label")).toBe("Skala");
  const radios = [...group.querySelectorAll<HTMLInputElement>("input")];
  expect(radios.map((r) => [r.closest("label")!.textContent, r.checked])).toEqual([["Hari", false], ["Minggu", true], ["Bulan", false]]);
  act(() => radios[0].click());
  expect(onZoomChange).toHaveBeenCalledWith("day");
  media = (q) => q.includes("max-width");
  act(() => root.unmount());
  root = createRoot(host);
  show();
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="Skala"]')!;
  expect(select.selectedOptions[0].textContent).toBe("Skala: Minggu");
});

test("the view-only notice: below 1024 px or on touch, not in an archived project", () => {
  const text = "Di layar ini Gantt hanya untuk melihat. Ubah tanggal lewat panel task.";
  render([item(1, "2026-12-10", "2026-12-20")]);
  expect(host.textContent).not.toContain(text);
  act(() => root.unmount());
  root = createRoot(host);
  media = (q) => !q.includes("pointer: fine") && !q.includes("max-width"); // touch at any width
  show();
  expect(host.textContent).toContain(text);
  expect(host.querySelector("[data-quick-add]")).not.toBeNull();
  rerender({ readOnly: true });
  expect(host.textContent).not.toContain(text);
  expect(host.querySelector("[data-quick-add]")).toBeNull();
});

test("no dated task: the empty state with the undated ones open below; the quick add stays the same input", () => {
  render([item(1), item(2)]);
  expect(host.querySelector('[role="status"]')!.textContent).toBe('Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat, atau pakai "Jadwalkan" di bawah.');
  const toggle = () => [...host.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Belum dijadwalkan"))!;
  expect(toggle().textContent).toBe("Belum dijadwalkan (2)");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  const input = host.querySelector<HTMLInputElement>("[data-quick-add]")!;
  act(() => input.focus());
  const items = mapOf([item(1, "2026-12-10", "2026-12-20"), item(2)]);
  rerender({ items, allItems: items });
  expect(bar(1)).not.toBeNull();
  expect(document.activeElement).toBe(input);
  expect(host.querySelector("[data-quick-add]")).toBe(input);
  // It does not fold up under the user's hands.
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(toggle().textContent).toBe("Belum dijadwalkan (1)");
  act(() => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
});

test("an empty project and a filter without a match", () => {
  render([]);
  expect(host.textContent).toContain("Belum ada task");
  rerender({ filtered: true });
  expect(host.textContent).toContain("Tidak ada task yang cocok dengan filter.");
});

test("the focused bar stays mounted while its row is scrolled away; when its task goes, the neighbour takes the focus", () => {
  const list = Array.from({ length: 400 }, (_, i) => item(i + 1, "2026-12-10", "2026-12-20"));
  render(list);
  act(() => bar(3)!.focus());
  scroll({ top: 12_000 });
  expect(document.activeElement).toBe(bar(3));
  scroll({ top: 0 });
  const items = mapOf(list.filter((i) => i.id !== "i3"));
  rerender({ items, allItems: items });
  expect(document.activeElement).toBe(bar(4));
});

test("a sub-task is under its parent and says so; with the parent filtered out it names it", () => {
  const list = [item(1, "2026-12-10", "2026-12-20"), item(2, "2026-12-11", "2026-12-12"), item(3, "2026-12-15", "2026-12-16", { parent_id: "i1" })];
  const meta = new Map([["i3", { blocked: false, progress: null, parentKey: "BIL-1" }]]);
  render(list, { meta });
  expect(rows().map((r) => r.dataset.itemId)).toEqual(["i1", "i3", "i2"]);
  expect(rows()[1].textContent).toContain("Sub-task dari BIL-1");
  expect(rows()[1].querySelector("[data-parent-line]")).toBeNull();
  rerender({ items: mapOf(list.slice(1)) });
  expect(rows().map((r) => r.dataset.itemId)).toEqual(["i2", "i3"]);
  expect(rows()[1].querySelector("[data-parent-line]")!.textContent).toContain("↳ ");
});

test("more than 500 arrows: says that some are left out", () => {
  const list = Array.from({ length: 50 }, (_, i) => item(i + 1, "2026-12-10", "2026-12-20"));
  const rels: Relation[] = [];
  for (let a = 1; a <= 25; a++) for (let b = 26; b <= 50; b++) rels.push(blocks(a, b));
  render(list, { relations: mapOf(rels.slice(0, 500)) });
  const text = "Sebagian panah tidak ditampilkan. Persempit filter.";
  expect(host.textContent).not.toContain(text);
  rerender({ relations: mapOf(rels) });
  expect(host.querySelectorAll("path[data-arrow]")).toHaveLength(500);
  expect(host.textContent).toContain(text);
});

test("a task wholly outside the three years keeps a link at the edge with its date", () => {
  render([item(1, "2026-12-10", "2026-12-20"), item(2, null, "2099-01-03", { title: "Salah tahun" })]);
  expect(bar(2)!.textContent).toContain("3 Jan 2099");
  expect(bar(2)!.getAttribute("aria-label")).toBe("BIL-2 Salah tahun, tenggat Sab, 3 Jan, di luar linimasa: 3 Jan 2099");
});
