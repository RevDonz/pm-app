import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dismissSnackbar, getSnackbar } from "@/lib/snackbar";
import type { Status } from "@/lib/types";
import { ArchiveColumnDialog } from "./ArchiveColumnDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const done = { id: "s-done", name: "Done", category: "done", color: "#000", position: 5 } as unknown as Status;
let host: HTMLDivElement;
let root: Root;
let answer: { archived: number; skipped: number };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fetchMock = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => dismissSnackbar());
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}
const button = (name: string) => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === name) as HTMLButtonElement | undefined;

test("asks with the count and the column, then reports skipped parents inline", async () => {
  answer = { archived: 45, skipped: 3 };
  const onClose = vi.fn();
  act(() => root.render(<ArchiveColumnDialog projectId="p1" status={done} count={48} onClose={onClose} />));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Arsipkan 48 task di kolom Done?");
  expect(dialog.textContent).toContain("Task tetap bisa dicari dan dipulihkan dari halaman Arsip.");
  expect(button("Batal")).toBeDefined();

  act(() => button("Arsipkan")!.click());
  await settle();
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/api/projects/p1/archive-closed");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ status_id: "s-done" });
  // The cards leave with the echoes; the question keeps the count it was asked with.
  act(() => root.render(<ArchiveColumnDialog projectId="p1" status={done} count={3} onClose={onClose} />));
  expect(dialog.textContent).toContain("Arsipkan 48 task di kolom Done?");
  expect(document.querySelector("[data-archive-result]")?.textContent).toBe("45 diarsipkan. 3 dilewati karena sub-task belum selesai.");
  expect(onClose).not.toHaveBeenCalled();
  act(() => button("Tutup")!.click());
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("nothing skipped: the dialog closes and the snackbar says how many went", async () => {
  answer = { archived: 4, skipped: 0 };
  const onClose = vi.fn();
  act(() => root.render(<ArchiveColumnDialog projectId="p1" status={done} count={4} onClose={onClose} />));
  act(() => button("Arsipkan")!.click());
  await settle();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(getSnackbar()?.text).toBe("4 diarsipkan.");
  expect(getSnackbar()?.statusId).toBe("s-done");
});
