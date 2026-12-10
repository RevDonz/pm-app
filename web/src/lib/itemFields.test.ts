import { describe, expect, it } from "vitest";
import { parseDueInput, presenceText, suggestMembers, validateTitle } from "./itemFields";

describe("validateTitle", () => {
  it("accepts 1..300 characters after trimming and returns the trimmed title", () => {
    expect(validateTitle("  Halo ")).toEqual({ ok: true, value: "Halo" });
    expect(validateTitle("a".repeat(300))).toEqual({ ok: true, value: "a".repeat(300) });
  });
  it("rejects empty and whitespace-only", () => {
    expect(validateTitle("")).toEqual({ ok: false, error: "Judul harus 1–300 karakter" });
    expect(validateTitle("   ")).toEqual({ ok: false, error: "Judul harus 1–300 karakter" });
  });
  it("rejects 301 characters, counting code points like the server", () => {
    expect(validateTitle("a".repeat(301)).ok).toBe(false);
    expect(validateTitle("😀".repeat(300)).ok).toBe(true);
    expect(validateTitle("😀".repeat(301)).ok).toBe(false);
  });
});

describe("presenceText", () => {
  it("is null when nobody else is here", () => {
    expect(presenceText([])).toBeNull();
  });
  it("lists up to 3 names then +n", () => {
    expect(presenceText(["Andi"])).toBe("Andi juga membuka task ini");
    expect(presenceText(["Andi", "Budi", "Cici"])).toBe("Andi, Budi, Cici juga membuka task ini");
    expect(presenceText(["Andi", "Budi", "Cici", "Dedi", "Eka"])).toBe("Andi, Budi, Cici +2 juga membuka task ini");
  });
});

describe("suggestMembers", () => {
  const m = (id: string, name: string, handle: string) => ({ id, name, handle, avatar_color: "#000", role: "member" as const });
  const members = [m("1", "Budi Santoso", "budi"), m("2", "Andi Wijaya", "andi"), m("3", "Sari Budiman", "sari")];
  it("lists everyone for an empty query, by name", () => {
    expect(suggestMembers(members, "").map((x) => x.label)).toEqual(["andi", "budi", "sari"]);
  });
  it("matches handle or name, handle prefix first, and carries id + handle as the node attrs", () => {
    expect(suggestMembers(members, "bud")).toEqual([
      { id: "1", label: "budi", name: "Budi Santoso" },
      { id: "3", label: "sari", name: "Sari Budiman" },
    ]);
  });
  it("is case-insensitive and empty when nothing matches", () => {
    expect(suggestMembers(members, "ANDI")).toHaveLength(1);
    expect(suggestMembers(members, "zzz")).toEqual([]);
  });
});

describe("parseDueInput", () => {
  it("accepts a complete plausible date and an empty value (clear)", () => {
    expect(parseDueInput("2026-12-25")).toEqual({ ok: true, value: "2026-12-25" });
    expect(parseDueInput("")).toEqual({ ok: true, value: null });
    expect(parseDueInput("2028-02-29")).toEqual({ ok: true, value: "2028-02-29" });
  });
  it("ignores the half-typed years Chromium reports one digit at a time", () => {
    for (const v of ["0002-12-25", "0020-12-25", "0202-12-25", "1899-12-25"]) expect(parseDueInput(v)).toEqual({ ok: false });
  });
  it("ignores malformed and impossible dates", () => {
    for (const v of ["2026-13-01", "2026-02-30", "2027-02-29", "12/25/2026", "2026-12"]) expect(parseDueInput(v)).toEqual({ ok: false });
  });
});
