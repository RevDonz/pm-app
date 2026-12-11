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

const dialogClasses = (variant: "modal" | "sheet" | "drawer") => {
  act(() =>
    root.render(
      <Dialog open onOpenChange={() => {}} title="Panel" variant={variant}>
        <p>isi</p>
      </Dialog>,
    ),
  );
  return document.querySelector('[role="dialog"]')!.className.split(/\s+/);
};

test("Dialog: the sheet starts below the desktop system bar; the phone-only drawer keeps clear of the bottom bar", () => {
  expect(dialogClasses("sheet")).toContain("md:top-[var(--sysbar-h,0px)]");
  const drawer = dialogClasses("drawer");
  expect(drawer).toContain("max-md:pb-[var(--sysbar-h,0px)]");
  expect(drawer.some((c) => c.startsWith("md:top-"))).toBe(false); // the drawer is md:hidden
});

test("Dialog: on phones a centred modal fits above the bottom system bar", () => {
  const modal = dialogClasses("modal");
  // Centred in the space above the bar, never taller than it, scrolling when it has to.
  expect(modal).toEqual(
    expect.arrayContaining([
      "max-md:top-[calc(50%-var(--sysbar-h,0px)/2)]",
      "max-md:max-h-[calc(100dvh-2rem-var(--sysbar-h,0px))]",
      "max-md:overflow-y-auto",
    ]),
  );
});
