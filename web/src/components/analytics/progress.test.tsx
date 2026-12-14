import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ProgressCard } from "./ProgressCard";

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

const render = (el: React.ReactElement) => act(async () => root.render(el));
const bars = () => [...host.querySelectorAll('[role="progressbar"]')].map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-valuenow"), b.getAttribute("aria-valuetext")]);
const rows = () => [...host.querySelectorAll("li")].map((li) => li.textContent);

test("the card shows the whole project and every module, each bar named", async () => {
  await render(
    <ProgressCard
      progress={{
        done: 34,
        total: 50,
        modules: [
          { module_id: "m1", name: "Pembayaran", done: 1, total: 2 },
          { module_id: "m2", name: "Laporan", done: 0, total: 0 },
          { module_id: null, name: "Tanpa modul", done: 33, total: 48 },
        ],
      }}
    />,
  );
  expect(host.querySelector("h3")!.textContent).toBe("Progres");
  expect(bars()).toEqual([
    ["Progres proyek", "68", "68% · 34 dari 50 task"],
    ["Progres modul Pembayaran", "50", "50% · 1 dari 2 task"],
    // No bar for "Laporan": there is nothing to measure.
    ["Progres task tanpa modul", "69", "69% · 33 dari 48 task"],
  ]);
  expect(rows()).toEqual(["Pembayaran50% · 1 dari 2 task", "LaporanBelum ada task", "Tanpa modul69% · 33 dari 48 task"]);
});

test("a project without tasks says so and has no percentage", async () => {
  await render(<ProgressCard progress={{ done: 0, total: 0, modules: [] }} />);
  expect(host.textContent).toContain("Belum ada task");
  expect(host.textContent).not.toMatch(/%|NaN/);
  expect(bars()).toEqual([]);
  expect(host.querySelector("ul")).toBeNull();
});

test("a long module list shows 10, then all on request", async () => {
  const modules = Array.from({ length: 13 }, (_, i) => ({ module_id: `m${i}`, name: `Modul ${i}`, done: 0, total: 1 }));
  await render(<ProgressCard progress={{ done: 0, total: 13, modules }} />);
  expect(rows()).toHaveLength(10);
  const more = [...host.querySelectorAll("button")].find((b) => b.textContent === "Tampilkan semua (13)")!;
  await act(async () => more.click());
  expect(rows()).toHaveLength(13);
});
