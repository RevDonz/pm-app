import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { REMOTE_FLASH_CLASS, flashRemote } from "./remoteFlash";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("remote flash lasts 1.5s and restarts on a second change", () => {
  const el = document.createElement("div");
  flashRemote(el);
  expect(el.classList.contains(REMOTE_FLASH_CLASS)).toBe(true);
  vi.advanceTimersByTime(1000);
  flashRemote(el); // restarts the 1.5s window
  vi.advanceTimersByTime(1499);
  expect(el.classList.contains(REMOTE_FLASH_CLASS)).toBe(true);
  vi.advanceTimersByTime(1);
  expect(el.classList.contains(REMOTE_FLASH_CLASS)).toBe(false);
  flashRemote(null); // no-op
});
