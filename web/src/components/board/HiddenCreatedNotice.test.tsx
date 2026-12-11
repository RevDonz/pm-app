import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HiddenCreatedNotice } from "./HiddenCreatedNotice";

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

test("HiddenCreatedNotice: says which task is hidden, is no live region itself, and Hapus filter puts the focus back in the quick add", () => {
  const onClear = vi.fn();
  const onOpen = vi.fn();
  act(() =>
    root.render(
      <section data-quick-add-host="">
        <input aria-label="Tambah task di To Do" />
        <HiddenCreatedNotice itemKey="BIL-143" onClearFilter={onClear} onOpen={onOpen} />
      </section>,
    ),
  );
  expect(host.textContent).toContain("BIL-143 dibuat, tapi tersembunyi oleh filter.");
  expect(host.querySelector("[role='status']")).toBeNull(); // the page's always-mounted status line announces it
  const [clear, open] = [...host.querySelectorAll("button")];
  expect(clear.textContent).toBe("Hapus filter");
  act(() => clear.click());
  expect(onClear).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(host.querySelector("input"));
  act(() => open.click());
  expect(onOpen).toHaveBeenCalledOnce();
});
