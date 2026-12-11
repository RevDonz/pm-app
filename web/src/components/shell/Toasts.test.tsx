import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toastQueue } from "@/lib/toasts";
import { Toasts } from "./Toasts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  toastQueue.setSelf("me");
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  for (const t of toastQueue.visible()) toastQueue.dismiss(t.id);
  toastQueue.resume();
  toastQueue.setSelf(null);
  vi.useRealTimers();
});

test("renders a polite live region, skips own actions, pauses on hover and expires after 4s", () => {
  act(() => root.render(<Toasts />));
  const region = host.querySelector("[aria-live]") as HTMLElement;
  expect(region.getAttribute("aria-live")).toBe("polite");

  act(() => toastQueue.push({ actorId: "me", actorName: "Saya", text: "Saya memindahkan BIL-1" }));
  expect(region.textContent).toBe("");
  act(() => toastQueue.push({ actorId: "a", actorName: "Ani", text: "Ani memindahkan BIL-2 ke Done" }));
  expect(region.textContent).toContain("Ani memindahkan BIL-2 ke Done");

  // Hover pauses: long after 4s it is still there.
  act(() => {
    region.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => vi.advanceTimersByTime(10_000));
  expect(region.textContent).toContain("Ani memindahkan BIL-2 ke Done");

  // Leaving resumes; it expires after the remaining time.
  act(() => {
    region.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  });
  act(() => vi.advanceTimersByTime(3999));
  expect(region.textContent).toContain("Ani");
  act(() => vi.advanceTimersByTime(2));
  expect(region.textContent).toBe("");
});

test("the close button dismisses a toast", () => {
  act(() => root.render(<Toasts />));
  act(() => toastQueue.push({ actorId: "b", actorName: "Budi", text: "Budi mengubah BIL-3" }));
  const btn = host.querySelector('button[aria-label="Tutup notifikasi"]') as HTMLButtonElement;
  act(() => btn.click());
  expect(host.querySelector("[aria-live]")?.textContent).toBe("");
});

test("lifts above the phone system bar only: desktop keeps bottom-4 (the bar is at the top there)", () => {
  act(() => root.render(<Toasts />));
  const region = host.querySelector("[aria-live]") as HTMLElement;
  const classes = region.className.split(/\s+/);
  expect(classes).toContain("bottom-[calc(1rem+var(--sysbar-h,0px))]");
  expect(classes).toContain("md:bottom-4");
});
