import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Item, Status } from "@/lib/types";
import { MoveMenu } from "./MoveMenu";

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

const STATUSES: Status[] = [
  { id: "s1", name: "To Do", category: "unstarted", position: 1, color: "#888" },
  { id: "s2", name: "In Progress", category: "started", position: 2, color: "#888" },
];
const ITEM = { id: "i1", key: "BIL-1", status_id: "s1" } as Item;

function render(onSelect = vi.fn()) {
  act(() => root.render(<MoveMenu item={ITEM} statuses={STATUSES} onSelect={onSelect} revealOnHover />));
  return onSelect;
}
const button = () => host.querySelector<HTMLButtonElement>("button")!;
const items = () => [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);

test("MoveMenu: a plain button that reads like the menu trigger until it is used", () => {
  render();
  const b = button();
  expect(b.getAttribute("aria-label")).toBe("Pindahkan BIL-1 ke…");
  expect(b.getAttribute("aria-haspopup")).toBe("menu");
  expect(b.getAttribute("aria-expanded")).toBe("false");
  expect(b.getAttribute("data-state")).toBe("closed");
  expect(b.id).toBe(""); // no Radix trigger yet
  // The pointer moving onto it swaps in the real trigger, still closed.
  act(() => b.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
  expect(button().id).not.toBe("");
  expect(button().getAttribute("aria-expanded")).toBe("false");
});

test("MoveMenu: a press on the plain button opens the menu at once", () => {
  const onSelect = render();
  act(() => button().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })));
  expect(items()).toEqual(["📋To Dosekarang", "🚀In Progress"]);
  act(() => (document.querySelectorAll<HTMLElement>('[role="menuitem"]')[1]).click());
  expect(onSelect).toHaveBeenCalledWith(STATUSES[1]);
});

test("MoveMenu: the focus alone swaps nothing; Enter on the focused plain button opens the menu", () => {
  render();
  const plain = button();
  act(() => plain.focus());
  expect(button()).toBe(plain); // same element: the focus never leaves the page
  expect(document.activeElement).toBe(plain);
  act(() => plain.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  expect(items()).toHaveLength(2);
});

test("MoveMenu: a click without a pointer (assistive technology, detail 0) opens the menu", () => {
  render();
  act(() => button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })));
  expect(items()).toHaveLength(2);
});

test("MoveMenu: a pointer click (detail 1) on the plain button does not open it by itself", () => {
  render();
  act(() => button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })));
  expect(items()).toHaveLength(0);
});
