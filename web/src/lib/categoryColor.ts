// Colours by status category (spec §5.0.7, G90): Gantt bars, Kalender chips, charts and legends use these
// tokens, never `status.color` or `label.color` as a fill (a user's colour has no contrast guarantee).
// Selesai and Dibatalkan are muted with MUTED_CATEGORY_OPACITY; Dibatalkan is also hatched (.cat-hatch in
// globals.css for HTML, HatchPattern for SVG), so the two stay apart without relying on hue (WCAG 1.4.1).

import { createElement, type ReactElement } from "react";
import type { StatusCategory } from "./types";

export const CATEGORY_TOKEN: Record<StatusCategory, string> = {
  backlog: "var(--cat-backlog)",
  unstarted: "var(--cat-unstarted)",
  started: "var(--cat-started)",
  review: "var(--cat-review)",
  awaiting_confirmation: "var(--cat-awaiting)",
  done: "var(--cat-done)",
  cancelled: "var(--cat-cancelled)",
};

/**
 * Text on a category colour (Kalender chips, legends with a coloured background): the category at 15 %
 * behind --text, never white on a full fill (tokens.test.ts checks >= 4.5:1 for exactly these classes).
 * Literal strings so Tailwind generates them.
 */
export const CATEGORY_TINT_CLASS: Record<StatusCategory, string> = {
  backlog: "bg-cat-backlog/15 text-text",
  unstarted: "bg-cat-unstarted/15 text-text",
  started: "bg-cat-started/15 text-text",
  review: "bg-cat-review/15 text-text",
  awaiting_confirmation: "bg-cat-awaiting/15 text-text",
  done: "bg-cat-done/15 text-text",
  cancelled: "bg-cat-cancelled/15 text-text",
};

/** Opacity of a closed category's fill (Selesai, Dibatalkan). */
export const MUTED_CATEGORY_OPACITY = 0.55;

/** Closed work: drawn at MUTED_CATEGORY_OPACITY. */
export function isMutedCategory(c: StatusCategory): boolean {
  return c === "done" || c === "cancelled";
}

/** Dibatalkan: hatched on top of being muted. */
export function isHatchedCategory(c: StatusCategory): boolean {
  return c === "cancelled";
}

/** The id of HatchPattern's <pattern>: fill a cancelled shape with `url(#pm-hatch)`. */
export const HATCH_PATTERN_ID = "pm-hatch";

/**
 * The SVG twin of `.cat-hatch`: --cat-cancelled with diagonal --surface stripes. Render it once inside the
 * chart's <defs>; a Dibatalkan bar then uses `fill="url(#pm-hatch)"` (plus MUTED_CATEGORY_OPACITY).
 * Colours go through `style`, since var() is not reliable in SVG presentation attributes.
 */
export function HatchPattern(): ReactElement {
  return createElement(
    "pattern",
    { id: HATCH_PATTERN_ID, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" },
    createElement("rect", { width: 6, height: 6, style: { fill: CATEGORY_TOKEN.cancelled } }),
    createElement("line", { x1: 0, y1: 0, x2: 0, y2: 6, strokeWidth: 2, style: { stroke: "var(--surface)", strokeOpacity: 0.55 } }),
  );
}
