import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { CopyTextButton } from "./CopyTextButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("a page that cannot be turned into text: the button says so instead of failing quietly", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <CopyTextButton
        text={() => {
          throw new TypeError("Cannot convert object to primitive value");
        }}
      />,
    ),
  );
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Isi tidak bisa disalin.");
  expect(writeText).not.toHaveBeenCalled();
  expect(host.querySelector("textarea")).toBeNull();
  act(() => root.unmount());
  host.remove();
});
