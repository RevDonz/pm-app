import { describe, expect, it } from "vitest";
import { safeNext } from "./safe-next";

describe("safeNext", () => {
  it("accepts same-origin absolute paths with query", () => {
    expect(safeNext("/p/BIL?view=list")).toBe("/p/BIL?view=list");
    expect(safeNext("/")).toBe("/");
  });
  it.each([
    ["//evil.com"],
    ["/\\evil.com"],
    ["https://evil.com"],
    ["javascript:alert(1)"],
    ["evil.com"],
    [""],
  ])("rejects %j", (v) => {
    expect(safeNext(v)).toBe("/");
  });
  it("rejects null and undefined", () => {
    expect(safeNext(null)).toBe("/");
    expect(safeNext(undefined)).toBe("/");
  });
  it("rejects control characters that browsers strip", () => {
    expect(safeNext("/\t/evil.com")).toBe("/");
    expect(safeNext("/\n/evil.com")).toBe("/");
  });
});
