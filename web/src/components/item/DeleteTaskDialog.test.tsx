import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Item } from "@/lib/types";
import { DeleteTaskDialog } from "./DeleteTaskDialog";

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

const item = { id: "i1", key: "BIL-7" } as Item;
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);

test("DeleteTaskDialog: one copy for the panel and the palette; Batal and Hapus; busy and error states", () => {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  act(() => root.render(<DeleteTaskDialog state={{ item, busy: false, error: null }} onCancel={onCancel} onConfirm={onConfirm} />));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Hapus BIL-7?");
  expect(dialog.textContent).toContain("Task akan hilang dari papan untuk semua orang.");
  act(() => button("Hapus")!.click());
  expect(onConfirm).toHaveBeenCalledTimes(1);
  act(() => button("Batal")!.click());
  expect(onCancel).toHaveBeenCalledTimes(1);

  // Busy: Batal is off; an error shows as an alert.
  act(() => root.render(<DeleteTaskDialog state={{ item, busy: true, error: null }} onCancel={onCancel} onConfirm={onConfirm} />));
  expect(button("Batal")!.disabled).toBe(true);
  act(() => root.render(<DeleteTaskDialog state={{ item, busy: false, error: "Gagal menghapus task." }} onCancel={onCancel} onConfirm={onConfirm} />));
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Gagal menghapus task.");

  // Closed.
  act(() => root.render(<DeleteTaskDialog state={null} onCancel={onCancel} onConfirm={onConfirm} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
