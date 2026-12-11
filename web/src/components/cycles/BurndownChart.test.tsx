import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Burndown } from "@/lib/burndownGeometry";
import { BurndownChart } from "./BurndownChart";
import { BurndownTable } from "./BurndownTable";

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

const data: Burndown = {
  metric: "points",
  days: [
    { date: "2026-12-14", scope: 30, remaining: 30, ideal: 30 },
    { date: "2026-12-15", scope: 30, remaining: 24, ideal: 15 },
    { date: "2026-12-16", scope: 30, remaining: 12, ideal: 0 },
  ],
  current: { scope: 30, remaining: 12, done: 18 },
};

const tooltip = () => host.querySelector<HTMLElement>("[data-chart-tooltip]");

test("chart keyboard: ArrowRight moves the tooltip to the next day", () => {
  act(() => root.render(<BurndownChart data={data} todayIdx={1} showToday height={220} />));
  const chart = host.querySelector<HTMLElement>("[role='group']")!;
  expect(chart.tabIndex).toBe(0);
  expect(chart.getAttribute("aria-label")).toContain("Grafik burndown");
  // Focus starts on today.
  act(() => chart.focus());
  expect(tooltip()?.textContent).toBe("Sel 15 Des · sisa 24 dari 30 poin");
  act(() => {
    chart.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(tooltip()?.textContent).toBe("Rab 16 Des · sisa 12 dari 30 poin");
  // The last day stays the last day; ArrowLeft goes back; Home to the first.
  act(() => {
    chart.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(tooltip()?.textContent).toBe("Rab 16 Des · sisa 12 dari 30 poin");
  act(() => {
    chart.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  });
  expect(tooltip()?.textContent).toBe("Sen 14 Des · sisa 30 dari 30 poin");
  // The live region reads the same text.
  expect(host.querySelector("[aria-live='polite']")?.textContent).toBe("Sen 14 Des · sisa 30 dari 30 poin");
  // Lines and labels: colours only through tokens.
  const svg = host.querySelector("svg")!;
  expect(svg.querySelector("[data-line='ideal']")?.getAttribute("stroke-dasharray")).toBe("4 4");
  expect(svg.querySelector("[data-line='remaining']")?.getAttribute("stroke")).toBe("var(--accent)");
  expect(svg.querySelector("[data-line='scope']")?.getAttribute("stroke")).toBe("var(--border-strong)");
  expect(svg.textContent).toContain("Hari ini");
  expect(svg.innerHTML).not.toMatch(/#[0-9a-f]{3,6}\b/i);
});

test("table has a caption and the four columns", () => {
  act(() => root.render(<BurndownTable data={{ ...data, days: [...data.days, { date: "2026-12-17", scope: null, remaining: null, ideal: 0 }] }} cycleName="Sprint 12" />));
  const table = host.querySelector("table")!;
  expect(table.querySelector("caption")?.textContent).toBe("Burndown Sprint 12, dalam poin");
  expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["Tanggal", "Cakupan", "Sisa", "Ideal"]);
  const rows = [...table.querySelectorAll("tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent));
  expect(rows[1]).toEqual(["Sel 15 Des", "30", "24", "15"]);
  // A day still to come: no numbers yet.
  expect(rows[3]).toEqual(["Kam 17 Des", "–belum ada", "–belum ada", "0"]);
  expect(table.querySelector("tbody tr:last-child td [aria-hidden]")?.textContent).toBe("–");
  expect(table.querySelector("tbody th")?.getAttribute("scope")).toBe("row");
});

test("a one-day cycle: single points get dots, the y unit is named", () => {
  const one: Burndown = { metric: "count", days: [{ date: "2026-12-14", scope: 3, remaining: 2, ideal: 3 }], current: { scope: 3, remaining: 2, done: 1 } };
  act(() => root.render(<BurndownChart data={one} todayIdx={0} showToday height={200} />));
  const svg = host.querySelector("svg")!;
  expect(svg.querySelector("[data-dot='ideal']")).not.toBeNull();
  expect(svg.querySelector("[data-dot='scope']")).not.toBeNull();
  expect(svg.textContent).toContain("task");
});
