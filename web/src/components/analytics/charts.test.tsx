import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AnalyticsRange, SeriesPoint } from "@/lib/analytics";
import { CreatedDoneChart } from "./CreatedDoneChart";
import { HBarChart } from "./HBarChart";
import { VelocityChart } from "./VelocityChart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // jsdom has no layout: a name of more than 20 letters does not fit beside its bar.
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent!.length > 20 ? 200 : 0;
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const draw = (el: React.ReactElement) => act(() => root.render(el));
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.split(":")[0] === name)!;
const chart = () => host.querySelector<HTMLElement>('[role="group"][tabindex="0"]')!;
const tip = () => host.querySelector("[data-chart-tooltip]")?.textContent ?? null;
const said = () => host.querySelector("[data-chart-live]")!.textContent;
const key = (k: string) => act(() => void chart().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
const cells = () => [...host.querySelectorAll("tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent));

const RANGE: AnalyticsRange = { from: "2026-12-02", to: "2026-12-20", preset: "custom" };
const series: SeriesPoint[] = [
  { start: "2026-11-30", created: 5, done: 3, cancelled: 1 },
  { start: "2026-12-07", created: 0, done: 1204, cancelled: 0 },
  { start: "2026-12-14", created: 0, done: 0, cancelled: 0 },
];
const createdDone = (points = series, today = "2026-12-12") => (
  <CreatedDoneChart points={points} range={RANGE} bucket="week" today={today} caption="2 – 20 Des 2026" height={200} />
);

const people = [
  { key: "u1", label: "Budi Santoso yang namanya panjang sekali sampai terpotong", value: 1204 },
  { key: "u2", label: "Ani", value: 3, dot: "#ff0000", detail: "8 poin" },
  { key: "none", label: "Tanpa penerima", value: 0 },
];
const hbar = (
  <HBarChart
    title="Task terbuka per penerima tugas"
    summary="Terbanyak: Budi (1.204)."
    rows={people}
    unit="task terbuka"
    table={{ caption: "Task terbuka per penerima tugas", columns: ["Penerima", "Terbuka"], rows: people.map((p) => ({ key: p.key, cells: [p.label, p.value] })) }}
  />
);

test("HBarChart: value labels, a summary line, 'Lihat sebagai tabel' shows a captioned table", () => {
  draw(hbar);
  expect(host.querySelector("h3")!.textContent).toBe("Task terbuka per penerima tugas");
  expect(host.textContent).toContain("Terbanyak: Budi (1.204).");
  expect([...host.querySelectorAll("[data-bar-value]")].map((e) => e.textContent)).toEqual(["1.204", "3", "0"]);
  // Zero draws no bar; the label colour is a dot, never the bar.
  expect(host.querySelectorAll("[data-bar]")).toHaveLength(2);
  for (const b of host.querySelectorAll<HTMLElement>("[data-bar]")) expect(b.getAttribute("style")).toContain("var(--chart-1)");
  expect(host.querySelector("table")).toBeNull();

  act(() => button("Lihat sebagai tabel").click());
  expect(host.querySelector("caption")!.textContent).toBe("Task terbuka per penerima tugas");
  expect(cells()).toEqual([[people[0].label, "1.204"], ["Ani", "3"], ["Tanpa penerima", "0"]]);
  expect(chart()).toBeNull();
  act(() => button("Lihat sebagai grafik").click());
  expect(chart()).not.toBeNull();
});

test("chart tooltip moves with ArrowRight after focus", () => {
  draw(hbar);
  expect(tip()).toBeNull();
  act(() => chart().focus());
  expect(tip()).toContain(people[0].label); // the whole name, cut off beside the bar
  key("ArrowRight");
  expect(tip()).toBe("Ani3task terbuka8 poin");
  expect(said()).toBe("Ani: 3 task terbuka, 8 poin");
  key("End");
  key("ArrowRight");
  // Name and value already stand beside the bar: nothing to add, so no box over the other rows.
  expect(tip()).toBeNull();
  expect(said()).toBe("Tanpa penerima: 0 task terbuka");
  key("Escape");
  expect(tip()).toBeNull();

  // The columns start at the latest bucket that has numbers; the week is cut to the range.
  draw(createdDone());
  act(() => chart().focus());
  expect(said()).toBe("7–13 Des 2026: 0 dibuat, 1.204 selesai, 0 dibatalkan");
  key("ArrowLeft");
  expect(said()).toBe("2–6 Des 2026: 5 dibuat, 3 selesai, 1 dibatalkan");
  key("End");
  expect(said()).toBe("14–20 Des 2026: belum ada data");
});

test("CreatedDoneChart uses only var(--chart-1/2/3); no status or label colour reaches a fill", () => {
  draw(createdDone());
  const svg = host.querySelector("svg[data-plot]")!;
  const used = new Set([...svg.querySelectorAll("[data-series]")].flatMap((e) => [e.getAttribute("fill"), e.getAttribute("stroke")]).filter((c) => c && c !== "none" && c !== "var(--surface)"));
  expect([...used].sort()).toEqual(["var(--chart-1)", "var(--chart-2)", "var(--chart-3)"]);
  expect(svg.innerHTML).not.toMatch(/#[0-9a-f]{3,6}/i);
  // Zero draws nothing; the line stops at the last bucket that has begun.
  expect(svg.querySelectorAll('[data-series="0"]')).toHaveLength(1);
  expect(svg.querySelector('path[data-series="2"]')!.getAttribute("d")!.match(/[ML]/g)).toHaveLength(2);
  // The y axis starts at 0; every series is named.
  expect([...host.querySelectorAll("[data-y-tick]")].map((t) => t.textContent)).toEqual(["0", "500", "1.000", "1.500"]);
  expect(host.querySelector("[data-legend]")!.textContent).toBe("DibuatSelesaiDibatalkan");
  // A bucket still to come is missing, not 0.
  act(() => button("Lihat sebagai tabel").click());
  expect(cells()).toEqual([["2–6 Des 2026", "5", "3", "1"], ["7–13 Des 2026", "0", "1.204", "0"], ["14–20 Des 2026", "–belum ada", "–belum ada", "–belum ada"]]);
});

test("CreatedDoneChart: nothing in the range → its text; one bucket; 366 days keep their width and scroll", () => {
  draw(createdDone([{ start: "2026-12-07", created: 0, done: 0, cancelled: 0 }]));
  expect(host.textContent).toContain("Belum ada data untuk rentang ini.");
  expect(button("Lihat sebagai tabel")).toBeUndefined();
  draw(createdDone([{ start: "2026-12-07", created: 2, done: 0, cancelled: 1 }]));
  expect(host.querySelector('circle[data-series="2"]')).not.toBeNull(); // a line of one point would show nothing
  const days = Array.from({ length: 366 }, (_, i) => ({ start: new Date(Date.UTC(2025, 11, 12 + i)).toISOString().slice(0, 10), created: 1, done: 1, cancelled: 0 }));
  draw(<CreatedDoneChart points={days} range={{ from: "2025-12-12", to: "2026-12-12", preset: "custom" }} bucket="day" today="2026-12-12" caption="x" height={200} />);
  expect(Number(host.querySelector("svg[data-plot]")!.getAttribute("width"))).toBeGreaterThanOrEqual(366 * 8);
  expect(host.textContent).toContain("Geser untuk melihat seluruh rentang.");
});

/** Height of a column drawn by ColumnPlot's column(): from its first y (the baseline) to the top, after the Q. */
const columnHeight = (el: Element) => {
  const [, bottom, top] = /^M[\d.]+,([\d.]+)V[\d.]+Q[\d.]+,([\d.]+)/.exec(el.getAttribute("d")!)!;
  return Number(bottom) - Number(top);
};

test("CreatedDoneChart: a small number still shows, and the Dibatalkan line is drawn only where something was cancelled", () => {
  const at = (start: string, created: number, cancelled: number) => ({ start, created, done: 0, cancelled });
  const svg = () => host.querySelector("svg[data-plot]")!;
  draw(createdDone([at("2026-11-30", 1204, 0), at("2026-12-07", 1, 0)]));
  expect([...svg().querySelectorAll('[data-series="0"]')].map(columnHeight)).toEqual([expect.any(Number), 2]);
  // Nothing cancelled: no line, whose halo would cut the feet of the columns.
  expect(svg().querySelector('[data-series="2"]')).toBeNull();
  expect(svg().querySelector('[stroke="var(--surface)"]')).toBeNull();

  const days = [0, 0, 3, 0, 0, 2].map((c, i) => at(`2026-12-0${i + 2}`, 5, c));
  draw(<CreatedDoneChart points={days} range={RANGE} bucket="day" today="2026-12-12" caption="x" height={200} />);
  const d = svg().querySelector('path[data-series="2"]')!.getAttribute("d")!;
  expect(d.replace(/[\d.,]+/g, "")).toBe("MLLML"); // the 3rd to the 5th, then the 6th to the 7th
  // Six columns with room for their numbers still go without: the line would run through them.
  expect(svg().querySelectorAll("text[paint-order]")).toHaveLength(0);
  draw(createdDone([at("2026-12-07", 5, 0)]));
  expect(svg().querySelector("circle")).toBeNull();
});

test("VelocityChart: columns per cycle, the dashed average with its number, the notes", () => {
  const cycles = [
    { id: "c1", name: "Sprint 11", start_date: "2026-11-01", end_date: "2026-11-14", committed: 30, completed: 22 },
    { id: "c2", name: "Sprint 12", start_date: "2026-11-15", end_date: "2026-11-28", committed: 10, completed: 12 },
  ];
  draw(<VelocityChart velocity={{ metric: "points", cycles, average_last_3: 17 }} filtered={false} height={200} />);
  expect(host.querySelector("[data-reference]")!.getAttribute("stroke-dasharray")).toBeTruthy();
  expect(host.querySelector("[data-legend]")!.textContent).toBe("DirencanakanSelesaiRata-rata 2 siklus terakhir: 17 poin");
  expect(host.textContent).toContain("Dibatalkan tidak dihitung selesai.");
  expect(host.textContent).not.toContain("filter");
  act(() => chart().focus());
  expect(said()).toBe("Sprint 12 (15–28 Nov 2026): 10 direncanakan, 12 selesai");
  draw(<VelocityChart velocity={{ metric: "count", cycles, average_last_3: 17 }} filtered height={200} />);
  expect(host.textContent).toContain("Velocity tidak terpengaruh filter.");
  draw(<VelocityChart velocity={{ metric: "count", cycles: [], average_last_3: null }} filtered={false} height={200} />);
  expect(host.textContent).toContain("Velocity muncul setelah siklus pertama berakhir.");
});
