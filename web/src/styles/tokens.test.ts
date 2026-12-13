import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { CATEGORY_TINT_CLASS } from "../lib/categoryColor";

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

// Fase 3 §5.0.7 (G90): category and chart colours. Checked by the palette validator of plan R14.
const THEMES = [':root,\n[data-theme="light"]', '[data-theme="dark"]'] as const;
const CATS = ["backlog", "unstarted", "started", "review", "awaiting", "done", "cancelled"] as const;
const OPEN_CATS = ["backlog", "unstarted", "started", "review", "awaiting"] as const;
const CHARTS = ["chart-1", "chart-2", "chart-3"] as const;

/** Machado, Oliveira & Fernandes (2009), deuteranopia at severity 1.0, applied to linear RGB. */
const DEUTAN = [
  [0.367322, 0.860646, -0.227968],
  [0.280085, 0.672501, 0.047413],
  [-0.01182, 0.04294, 0.968881],
];
const toLin = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

function deuteranopia(c: [number, number, number]): [number, number, number] {
  const lin = c.map(toLin);
  return DEUTAN.map((row) => clamp01(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2])) as [number, number, number];
}

/** Linear sRGB (D65) to CIE L*a*b*. */
function lab([r, g, b]: [number, number, number]): [number, number, number] {
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const deltaE76 = (p: [number, number, number], q: [number, number, number]) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

test("every --cat-* and --chart-1..3 is >= 3:1 on --surface, light and dark", () => {
  for (const sel of THEMES) {
    const t = block(sel);
    for (const name of [...CATS.map((c) => `cat-${c}`), ...CHARTS]) {
      const v = t[`--${name}`];
      expect(v, `${sel} --${name}`).toBeDefined();
      expect(contrast(rgb(v), rgb(t["--surface"])), `${sel} --${name} ${v}`).toBeGreaterThanOrEqual(3);
      expect(css, `alias --color-${name}`).toMatch(new RegExp(`--color-${name}:\\s*var\\(--${name}\\);`));
    }
  }
});

test("open categories and chart series stay apart for deuteranopia (Machado 2009, CIE76 ΔE >= 10)", () => {
  for (const sel of THEMES) {
    const t = block(sel);
    for (const group of [OPEN_CATS.map((c) => `cat-${c}`), [...CHARTS]]) {
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const [a, b] = [t[`--${group[i]}`], t[`--${group[j]}`]];
          const d = deltaE76(lab(deuteranopia(rgb(a))), lab(deuteranopia(rgb(b))));
          expect(d, `${sel} --${group[i]} ${a} vs --${group[j]} ${b}`).toBeGreaterThanOrEqual(10);
        }
      }
    }
  }
  // The validator itself: red and green collapse for a deuteranope, blue and orange do not.
  expect(deltaE76(lab(deuteranopia(rgb("#d62728"))), lab(deuteranopia(rgb("#2ca02c"))))).toBeLessThan(10);
  expect(deltaE76(lab(deuteranopia(rgb("#1f77b4"))), lab(deuteranopia(rgb("#ff7f0e"))))).toBeGreaterThan(10);
});

test("--surface-muted is #f1f1f7 light and #13141c dark; --chart-grid is var(--border)", () => {
  expect(block(THEMES[0])["--surface-muted"]).toBe("#f1f1f7");
  expect(block(THEMES[1])["--surface-muted"]).toBe("#13141c");
  for (const sel of THEMES) expect(block(sel)["--chart-grid"], sel).toBe("var(--border)");
  expect(css).toMatch(/--color-surface-muted:\s*var\(--surface-muted\);/);
  expect(css).toMatch(/--color-chart-grid:\s*var\(--chart-grid\);/);
});

test("text on a category fill: --text on the shipped tint (bg-cat-*/N) is >= 4.5:1 on --surface and --surface-muted", () => {
  // The only text-on-category pairing in the app (lib/categoryColor.ts CATEGORY_TINT_CLASS); never white on a fill.
  for (const sel of THEMES) {
    const t = block(sel);
    for (const [category, cls] of Object.entries(CATEGORY_TINT_CLASS)) {
      const m = /\bbg-cat-([a-z]+)\/(\d+)\b/.exec(cls);
      expect(m, `${category}: ${cls}`).not.toBeNull();
      expect(cls.split(/\s+/), `${category}: ${cls}`).toContain("text-text");
      const fill = rgb(t[`--cat-${m![1]}`]);
      for (const under of ["--surface", "--surface-muted"]) {
        const tint = over(fill, Number(m![2]) / 100, rgb(t[under]));
        expect(contrast(rgb(t["--text"]), tint), `${sel} ${category} on ${under}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

test("light --cat-done and --chart-2 are #197a41", () => {
  expect(block(THEMES[0])["--cat-done"]).toBe("#197a41");
  expect(block(THEMES[0])["--chart-2"]).toBe("#197a41");
});
