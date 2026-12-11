import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DateFilter } from "@/lib/filter";
import { DateFilterField } from "./DateFilterField";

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

function render(field: "due" | "start", value: DateFilter | undefined, onChange: (v: DateFilter | undefined) => void) {
  act(() => root.render(<DateFilterField field={field} legend={field === "due" ? "Tenggat" : "Tanggal mulai"} value={value} onChange={onChange} />));
}

const radio = (text: string) => [...host.querySelectorAll("label")].find((l) => l.textContent?.trim() === text)!.querySelector("input")!;
const date = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
function setDate(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("DateFilterField: presets, Semua, and Terlambat only for Tenggat", () => {
  const onChange = vi.fn();
  render("due", undefined, onChange);
  expect([...host.querySelectorAll("label")].map((l) => l.textContent?.trim())).toEqual([
    "Semua",
    "Terlambat",
    "Hari ini",
    "Minggu ini",
    "Tanpa tenggat",
    "Rentang tanggal",
  ]);
  expect(radio("Semua").checked).toBe(true);
  act(() => radio("Terlambat").click());
  expect(onChange).toHaveBeenLastCalledWith({ preset: "overdue" });
  act(() => radio("Semua").click());
  expect(onChange).toHaveBeenLastCalledWith(undefined);

  render("start", undefined, onChange);
  expect([...host.querySelectorAll("label")].map((l) => l.textContent?.trim())).not.toContain("Terlambat");
  expect([...host.querySelectorAll("label")].map((l) => l.textContent?.trim())).toContain("Tanpa tanggal mulai");
});

test("DateFilterField: a range writes each valid form; a reversed range shows an error and is not written", () => {
  const onChange = vi.fn();
  render("due", undefined, onChange);
  act(() => radio("Rentang tanggal").click());
  expect(onChange).toHaveBeenLastCalledWith(undefined); // no date yet: no filter, but the inputs show
  setDate(date("Tenggat dari"), "2026-12-01");
  expect(onChange).toHaveBeenLastCalledWith({ from: "2026-12-01" });
  render("due", { from: "2026-12-01" }, onChange); // the echo keeps the draft
  expect(radio("Rentang tanggal").checked).toBe(true);
  setDate(date("Tenggat sampai"), "2026-11-30");
  expect(onChange).toHaveBeenLastCalledWith({ from: "2026-12-01" }); // not written
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Tanggal akhir tidak boleh sebelum tanggal awal.");
  expect(date("Tenggat sampai").getAttribute("aria-invalid")).toBe("true");
  setDate(date("Tenggat sampai"), "2026-12-31");
  expect(onChange).toHaveBeenLastCalledWith({ from: "2026-12-01", to: "2026-12-31" });
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("DateFilterField: an outside change (a chip removed, Hapus filter) replaces the draft", () => {
  const onChange = vi.fn();
  render("due", { from: "2026-12-01", to: "2026-12-31" }, onChange);
  expect(radio("Rentang tanggal").checked).toBe(true);
  expect(date("Tenggat dari").value).toBe("2026-12-01");
  render("due", undefined, onChange);
  expect(radio("Semua").checked).toBe(true);
  expect(host.querySelector('input[aria-label="Tenggat dari"]')).toBeNull();
  render("due", { preset: "today" }, onChange);
  expect(radio("Hari ini").checked).toBe(true);
});
