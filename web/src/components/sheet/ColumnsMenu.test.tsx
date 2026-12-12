import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ColumnsMenu, ColumnsSheet } from "./ColumnsMenu";
import { SheetSkeleton } from "./SheetSkeleton";
import { useSheetColumns } from "./useSheetColumns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const box = (label: string) => [...document.querySelectorAll("label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input")!;
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
const ticked = () => [...document.querySelectorAll<HTMLInputElement>("input:checked")].length;

for (const phone of [false, true]) {
  test(`${phone ? "ColumnsSheet" : "ColumnsMenu"}: ticks apply at once, Kode and Judul stay, Kembalikan bawaan resets`, () => {
    let shown: string[] = [];
    function Probe() {
      const choice = useSheetColumns("u1", "p1");
      shown = choice.columns;
      return phone ? <ColumnsSheet open onOpenChange={() => {}} {...choice} /> : <ColumnsMenu {...choice} />;
    }
    act(() => root.render(<Probe />));
    if (!phone) act(() => button("Kolom").click());
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Tampilkan kolom");
    expect(document.querySelectorAll("input").length).toBe(16);
    expect(ticked()).toBe(7);
    expect([box("Kode").disabled, box("Judul").disabled, box("Status").disabled]).toEqual([true, true, false]);
    act(() => box("Prioritas").click());
    act(() => box("Siklus").click());
    expect(shown).toEqual(["key", "title", "status", "assignees", "due", "estimate", "cycle"]);
    act(() => button("Kembalikan bawaan").click());
    expect(shown).toEqual(["key", "title", "status", "priority", "assignees", "due", "estimate"]);
    expect(ticked()).toBe(7);
  });
}

test("SheetSkeleton: the header with the user's columns and 12 rows", () => {
  act(() => root.render(<SheetSkeleton columns={["key", "title", "cycle"]} />));
  expect(host.querySelector('[role="status"]')!.getAttribute("aria-label")).toBe("Memuat tabel");
  expect(host.textContent).toBe("KodeJudulSiklusMemuat tabel…");
  expect(host.querySelectorAll("[data-skeleton-row]").length).toBe(12);
});
