import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EstimateField } from "./EstimateField";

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

function render(value: number | null, save = vi.fn(async () => true), error?: string) {
  act(() => root.render(<EstimateField value={value} save={save} error={error} disabled={false} />));
  return save;
}

const radios = () => [...host.querySelectorAll<HTMLElement>('[role="radio"]')];
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;

/** Sets an input's value the way React notices (the native setter, then an input event). */
function type(input: HTMLInputElement, text: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (el: HTMLElement, key: string) => act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

test("EstimateField: radiogroup 1 2 3 5 8 13; Lainnya… accepts 0–100; Kosongkan sends null", async () => {
  const save = render(3);
  const group = host.querySelector('[role="radiogroup"]')!;
  expect(group.getAttribute("aria-labelledby")).toBeTruthy();
  expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe("Estimasi");
  expect(radios().map((r) => r.textContent)).toEqual(["1", "2", "3", "5", "8", "13"]);
  expect(radios().map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true", "false", "false", "false"]);
  // Roving focus: only the checked chip is in the tab order.
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, -1, 0, -1, -1, -1]);

  await act(async () => radios()[4].click());
  expect(save).toHaveBeenLastCalledWith("estimate_points", { estimate_points: 8 }, { estimate_points: 8 });

  // Arrow keys only move focus (and the tab stop); picking is Space/Enter/click, so no PATCH per step.
  render(8, save);
  act(() => radios()[4].focus());
  await act(async () => press(radios()[4], "ArrowRight"));
  expect(document.activeElement).toBe(radios()[5]);
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, -1, -1, -1, -1, 0]);
  await act(async () => press(radios()[5], "Home"));
  expect(document.activeElement).toBe(radios()[0]);
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => radios()[5].click());
  expect(save).toHaveBeenLastCalledWith("estimate_points", { estimate_points: 13 }, { estimate_points: 13 });

  // Lainnya…: any whole number 0–100.
  act(() => button("Lainnya…").click());
  const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(input).not.toBeNull();
  expect(input.labels?.[0]?.textContent).toBe("Estimasi lain (0–100)");
  type(input, "101");
  await act(async () => press(input, "Enter"));
  expect(host.textContent).toContain("Estimasi harus angka 0–100.");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(save).toHaveBeenCalledTimes(2);
  type(input, "2.5");
  await act(async () => press(input, "Enter"));
  expect(save).toHaveBeenCalledTimes(2);
  type(input, "0");
  await act(async () => press(input, "Enter"));
  expect(save).toHaveBeenLastCalledWith("estimate_points", { estimate_points: 0 }, { estimate_points: 0 });
  expect(host.querySelector('input[type="number"]')).toBeNull(); // closed after saving

  // A custom value shows on the Lainnya button; no chip is checked.
  render(40, save);
  expect(radios().every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
  expect(radios()[0].tabIndex).toBe(0);
  expect(host.textContent).toContain("Lainnya: 40");

  await act(async () => button("Kosongkan").click());
  expect(save).toHaveBeenLastCalledWith("estimate_points", { estimate_points: null }, { estimate_points: null });

  // Nothing to clear without an estimate.
  render(null, save);
  expect(button("Kosongkan").disabled).toBe(true);
});

test("EstimateField shows the server's error inline", () => {
  render(5, vi.fn(async () => false), "Estimasi harus angka 0–100.");
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("Estimasi harus angka 0–100.");
});

/** Enter (or Esc) then the blur its unmount causes, before React re-renders: the blur handler still holds the old text. */
async function keyThenBlur(input: HTMLInputElement, key: string) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

test("Lainnya…: Enter sends exactly one save, Esc sends none (the blur that follows does not save again)", async () => {
  const save = render(null);
  act(() => button("Lainnya…").click());
  let input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  type(input, "21");
  await keyThenBlur(input, "Enter");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith("estimate_points", { estimate_points: 21 }, { estimate_points: 21 });

  render(null, save);
  act(() => button("Lainnya…").click());
  input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  type(input, "40");
  await keyThenBlur(input, "Escape");
  expect(save).toHaveBeenCalledTimes(1);
  expect(host.querySelector('input[type="number"]')).toBeNull();

  // Opening it again is a fresh entry: a blur commits as before.
  act(() => button("Lainnya…").click());
  input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  type(input, "7");
  await act(async () => void input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith("estimate_points", { estimate_points: 7 }, { estimate_points: 7 });
});
