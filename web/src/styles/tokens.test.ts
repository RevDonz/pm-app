import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";

const css = readFileSync(path.resolve(import.meta.dirname, "tokens.css"), "utf8");

/** The custom properties of the first rule whose selector contains `selector`. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

function rgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** WCAG 2.x relative luminance. */
function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `fg` at `alpha` over `bg` (e.g. bg-accent/15 over the opaque surface under it). */
function over(fg: [number, number, number], alpha: number, bg: [number, number, number]): [number, number, number] {
  return [0, 1, 2].map((i) => fg[i] * alpha + bg[i] * (1 - alpha)) as [number, number, number];
}

test("warning tokens reach 4.5:1 in light and dark", () => {
  for (const sel of [':root,\n[data-theme="light"]', '[data-theme="dark"]']) {
    const t = block(sel);
    expect(t["--warning-bg"], `${sel} --warning-bg`).toBeDefined();
    expect(t["--warning-fg"], `${sel} --warning-fg`).toBeDefined();
    expect(contrast(rgb(t["--warning-fg"]), rgb(t["--warning-bg"])), sel).toBeGreaterThanOrEqual(4.5);
    // The update notice: accent-text on bg-accent/15 over the bar's opaque surface.
    const info = over(rgb(t["--accent"]), 0.15, rgb(t["--surface"]));
    expect(contrast(rgb(t["--accent-text"]), info), `${sel} update notice`).toBeGreaterThanOrEqual(4.5);
  }
  expect(css).toMatch(/--color-warning-bg:\s*var\(--warning-bg\);/);
  expect(css).toMatch(/--color-warning-fg:\s*var\(--warning-fg\);/);
});
