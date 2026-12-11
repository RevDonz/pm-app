import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Dialog } from "./Dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** A primary-button click: Radix dialogs defer the outside dismissal from pointerdown to the click. */
async function press(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    vi.runAllTimers();
    await Promise.resolve();
  });
}

test("Dialog: a pointerdown inside [data-sysbar] does not close an open sheet", async () => {
  const onOpenChange = vi.fn();
  act(() =>
    root.render(
      <>
        <div data-sysbar>
          <button type="button">Coba lagi</button>
        </div>
        <p data-outside>elsewhere</p>
        <Dialog open onOpenChange={onOpenChange} title="Panel" variant="sheet">
          <p>isi</p>
        </Dialog>
      </>,
    ),
  );
  act(() => vi.runAllTimers()); // Radix attaches its outside-pointer listener on the next tick

  await press(document.querySelector("[data-sysbar] button")!);
  expect(onOpenChange).not.toHaveBeenCalled();

  // Anywhere else outside still closes it (the check above is not vacuous).
  await press(document.querySelector("[data-outside]")!);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("Dialog: sheet and drawer start below the system bar on desktop", () => {
  for (const variant of ["sheet", "drawer"] as const) {
    act(() =>
      root.render(
        <Dialog open onOpenChange={() => {}} title="Panel" variant={variant}>
          <p>isi</p>
        </Dialog>,
      ),
    );
    expect(document.querySelector('[role="dialog"]')!.className).toContain("md:top-[var(--sysbar-h,0px)]");
  }
});
