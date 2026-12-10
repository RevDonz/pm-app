import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { LABEL_COLORS, LABEL_PALETTE } from "./labelPalette";

const GO_FILE = path.resolve(process.cwd(), "../api/internal/importer/trello/import.go");

function goPalette(): Record<string, string> {
  const src = readFileSync(GO_FILE, "utf8");
  const block = /var labelPalette = map\[string\]string\{([\s\S]*?)\n\}/.exec(src);
  if (!block) throw new Error("labelPalette not found in import.go");
  const out: Record<string, string> = {};
  for (const m of block[1].matchAll(/"([a-z]+)":\s*"(#[0-9a-fA-F]{6})"/g)) out[m[1]] = m[2].toLowerCase();
  // Every `"name": "value"` pair in the block must have matched the strict pattern above.
  const pairs = [...block[1].matchAll(/"[^"]*"\s*:\s*"[^"]*"/g)].length;
  if (pairs !== Object.keys(out).length) throw new Error(`labelPalette has ${pairs} entries but ${Object.keys(out).length} parsed`);
  return out;
}

describe("label palette", () => {
  test("mirrors labelPalette in the Go Trello importer (same names, same colours)", () => {
    const go = goPalette();
    expect(Object.keys(go).length).toBeGreaterThan(5);
    const ts = Object.fromEntries(LABEL_PALETTE.map((c) => [c.trello, c.hex.toLowerCase()]));
    expect(ts).toEqual(go);
  });
  test("every swatch has a unique Indonesian name and a valid #rrggbb colour", () => {
    const names = LABEL_PALETTE.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("Hijau");
    for (const c of LABEL_PALETTE) expect(c.hex).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(LABEL_COLORS).toEqual(LABEL_PALETTE.map((c) => c.hex));
  });
});
