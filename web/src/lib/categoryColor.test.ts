import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { CATEGORY_ORDER } from "./statuses";
import { CATEGORY_TINT_CLASS, CATEGORY_TOKEN, HatchPattern, isHatchedCategory, isMutedCategory, MUTED_CATEGORY_OPACITY } from "./categoryColor";

test("every category maps to its --cat-* token; awaiting_confirmation to --cat-awaiting", () => {
  expect(CATEGORY_ORDER.map((c) => CATEGORY_TOKEN[c])).toEqual([
    "var(--cat-backlog)",
    "var(--cat-unstarted)",
    "var(--cat-started)",
    "var(--cat-review)",
    "var(--cat-awaiting)",
    "var(--cat-done)",
    "var(--cat-cancelled)",
  ]);
  const tokens = readFileSync(path.resolve(import.meta.dirname, "../styles/tokens.css"), "utf8");
  for (const v of Object.values(CATEGORY_TOKEN)) expect(tokens).toContain(`${v.slice(4, -1)}:`);
});

test("Selesai and Dibatalkan are muted at 0.55; only Dibatalkan is hatched", () => {
  expect(MUTED_CATEGORY_OPACITY).toBe(0.55);
  expect(CATEGORY_ORDER.filter(isMutedCategory)).toEqual(["done", "cancelled"]);
  expect(CATEGORY_ORDER.filter(isHatchedCategory)).toEqual(["cancelled"]);
});

test("HatchPattern is <pattern id=pm-hatch> in the cancelled colour; .cat-hatch is its CSS twin", () => {
  const svg = renderToStaticMarkup(HatchPattern());
  expect(svg).toMatch(/^<pattern id="pm-hatch"/);
  expect(svg).toContain("fill:var(--cat-cancelled)");
  expect(svg).toContain("stroke:var(--surface)");
  const globals = readFileSync(path.resolve(import.meta.dirname, "../app/globals.css"), "utf8");
  expect(globals).toMatch(/\.cat-hatch\s*\{[^}]*background-color:\s*var\(--cat-cancelled\)/);
});

test("text on a category colour is --text on a 15 % tint of it, never white", () => {
  expect(CATEGORY_ORDER.map((c) => CATEGORY_TINT_CLASS[c])).toEqual([
    "bg-cat-backlog/15 text-text",
    "bg-cat-unstarted/15 text-text",
    "bg-cat-started/15 text-text",
    "bg-cat-review/15 text-text",
    "bg-cat-awaiting/15 text-text",
    "bg-cat-done/15 text-text",
    "bg-cat-cancelled/15 text-text",
  ]);
  for (const cls of Object.values(CATEGORY_TINT_CLASS)) expect(cls).not.toMatch(/text-white|text-on-accent/);
});
