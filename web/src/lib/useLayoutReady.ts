import { useLayoutEffect, useRef } from "react";

/**
 * Marks `pm:layout-ready:{layout}` once, when a layout has first committed its rows (ruling R22; the gates of
 * e2e/layouts.perf.spec.ts measure from `pm:snapshot` to it). The mark is queued as a microtask: a virtualised
 * list asks for its rows from a layout effect, and React renders them before any microtask runs.
 */
export function useLayoutReady(layout: "spreadsheet" | "calendar" | "gantt", hasRows: boolean): void {
  const marked = useRef(false);
  useLayoutEffect(() => {
    if (marked.current || !hasRows) return;
    marked.current = true;
    queueMicrotask(() => performance.mark(`pm:layout-ready:${layout}`));
  }, [layout, hasRows]);
}
