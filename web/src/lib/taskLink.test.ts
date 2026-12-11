import { afterEach, expect, test, vi } from "vitest";
import { copyTaskLink, LINK_COPIED, LINK_COPY_FAILED, taskUrl } from "./taskLink";

afterEach(() => vi.unstubAllGlobals());

test("copyTaskLink: the board URL with the panel open; a refused or missing clipboard says so", async () => {
  expect(taskUrl("BIL", "BIL-7")).toBe(`${window.location.origin}/p/BIL?item=BIL-7`);
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  expect(await copyTaskLink("BIL", "BIL-7")).toBe(LINK_COPIED);
  expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/p/BIL?item=BIL-7`);
  vi.stubGlobal("navigator", { clipboard: { writeText: async () => Promise.reject(new Error("denied")) } });
  expect(await copyTaskLink("BIL", "BIL-7")).toBe(LINK_COPY_FAILED);
  vi.stubGlobal("navigator", {});
  expect(await copyTaskLink("BIL", "BIL-7")).toBe(LINK_COPY_FAILED);
});
