import { afterEach, expect, test } from "vitest";
import { focusMain } from "./focusMain";

afterEach(() => {
  document.body.innerHTML = "";
});

test("focusMain: main takes the focus with a temporary tabindex, given back on blur", () => {
  const main = document.createElement("main");
  document.body.append(main);
  expect(focusMain()).toBe(true);
  expect(document.activeElement).toBe(main);
  expect(main.getAttribute("tabindex")).toBe("-1");
  main.blur();
  expect(main.hasAttribute("tabindex")).toBe(false);
});

// --- T31 fix round 1 (from the T30 re-review)
test("focusMain: when the focus does not land on main, the tabindex and outline are undone at once", () => {
  const main = document.createElement("main");
  document.body.append(main);
  main.focus = () => {}; // something else keeps the focus
  expect(focusMain()).toBe(false);
  expect(main.hasAttribute("tabindex")).toBe(false);
  expect(main.style.outline).toBe("");
});
