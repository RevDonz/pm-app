"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { datesOf, dragDates, sameDates, type DragMode, type TaskDates } from "@/lib/gantt";
import { showSnackbar } from "@/lib/snackbar";
import type { Item } from "@/lib/types";
import { changedText, GANTT_STOP } from "./useSchedule";

/** A press that moves less than this is a click. */
const THRESHOLD = 4;
/**
 * Dates change only after this much sideways travel: at Bulan a day is 4 px, so a slip of the hand on a click
 * would otherwise move the task. Once dragging, any distance counts, so one day is still reachable.
 */
const DATE_THRESHOLD = 8;
/** Within this many px of an edge the timeline scrolls along, at most EDGE_SPEED px per frame. */
const EDGE = 40;
const EDGE_SPEED = 14;

export interface BarDragOptions {
  editable: boolean;
  scroller: RefObject<HTMLDivElement | null>;
  /** The height of the sticky header. */
  header: number;
  dayAt: (clientX: number) => number;
  scrollBy: (dx: number) => void;
  /** The task as it was last rendered, while it has a row. */
  itemOf: (id: string) => Item | undefined;
  /** The task as it is in the store now, if a drag of it may start. */
  grab: (id: string) => Item | undefined;
  setDraft: (id: string, dates: TaskDates | null) => void;
  commit: (id: string, key: string, from: TaskDates, to: TaskDates) => void;
  /** Drawing a dependency from the dot of `from`: where the pointer is and which bar is under it; null ends it. */
  onLink: (link: { from: string; x: number; y: number; over: string | null } | null) => void;
  onLinked: (from: string, to: string) => void;
}

interface Drag {
  id: string;
  key: string;
  mode: DragMode | "link";
  pointerId: number;
  x0: number;
  y0: number;
  x: number;
  y: number;
  /** The day under the pointer when it went down. */
  day0: number;
  from: TaskDates;
  to: TaskDates;
  over: string | null;
  /** Past the threshold. */
  live: boolean;
  frame: number;
  stop: () => void;
}

/** How fast to scroll for a pointer `d` px inside an edge, if it is moving towards it. */
const edgeSpeed = (d: number, towards: boolean) => (towards && d < EDGE ? (Math.min(EDGE, EDGE - d) / EDGE) * EDGE_SPEED : 0);

/**
 * Dragging on the timeline with a mouse or pen: the bar, its ends (`data-drag="start|end"`) or the dot that draws
 * a dependency (`data-drag="link"`). Only a draft until the release, which saves once. Esc, a lost pointer, and
 * a change or removal of the task by someone else end it without saving.
 *
 * Put `onPointerDown` on the grid; the pointer is captured by it only once the press became a drag, so a click
 * stays the link's.
 */
export function useBarDrag(options: BarDragOptions) {
  const now = useRef(options);
  useLayoutEffect(() => {
    now.current = options;
  });
  const drag = useRef<Drag | null>(null);

  const cancel = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    d.stop();
    if (d.mode === "link") now.current.onLink(null);
    else now.current.setDraft(d.id, null);
  }, []);

  useEffect(() => {
    const d = drag.current;
    if (!d) return;
    const it = options.itemOf(d.id);
    if (options.editable && it && (d.mode === "link" || sameDates(datesOf(it), d.from))) return;
    const said = d.live;
    cancel();
    if (said) showSnackbar({ text: changedText(d.key), focusFallback: GANTT_STOP });
  });
  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const { editable, grab, dayAt } = now.current;
      if (!editable || drag.current || e.button !== 0 || !e.isPrimary || e.pointerType === "touch" || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const target = e.target as HTMLElement;
      // data-kind: not the link of a task beyond the timeline's edge.
      const id = target.closest<HTMLElement>("[data-gantt-bar][data-kind]")?.dataset.ganttBar;
      const it = id && grab(id);
      if (!it) return;
      const grid = e.currentTarget;
      const mode = (target.closest<HTMLElement>("[data-drag]")?.dataset.drag ?? "move") as Drag["mode"];

      const update = (d: Drag) => {
        if (d.mode === "link") {
          const over = document.elementFromPoint(d.x, d.y)?.closest<HTMLElement>("[data-gantt-bar]")?.dataset.ganttBar ?? null;
          d.over = over === d.id ? null : over;
          return now.current.onLink({ from: d.id, x: d.x, y: d.y, over: d.over });
        }
        d.to = dragDates(d.from, d.mode, Math.round(now.current.dayAt(d.x) - d.day0));
        now.current.setDraft(d.id, d.to);
      };
      const tick = () => {
        const d = drag.current;
        const box = now.current.scroller.current;
        if (!d || !box) return;
        d.frame = requestAnimationFrame(tick);
        const r = box.getBoundingClientRect();
        const panel = box.querySelector<HTMLElement>("[data-gantt-corner]")!.offsetWidth;
        const dx = edgeSpeed(r.right - d.x, d.x > d.x0) - edgeSpeed(d.x - r.left - panel, d.x < d.x0);
        const dy = d.mode === "link" ? edgeSpeed(r.bottom - d.y, d.y > d.y0) - edgeSpeed(d.y - r.top - now.current.header, d.y < d.y0) : 0;
        if (!dx && !dy) return;
        if (dx) now.current.scrollBy(dx);
        if (dy) box.scrollTop += dy;
        update(d);
      };
      const onMove = (ev: PointerEvent) => {
        const d = drag.current;
        if (!d || ev.pointerId !== d.pointerId) return;
        d.x = ev.clientX;
        d.y = ev.clientY;
        if (!d.live) {
          const far = d.mode === "link" ? Math.hypot(d.x - d.x0, d.y - d.y0) >= THRESHOLD : Math.abs(d.x - d.x0) >= DATE_THRESHOLD;
          if (!far) return;
          d.live = true;
          grid.dataset.dragging = d.mode;
          try {
            grid.setPointerCapture(d.pointerId);
          } catch {
            return cancel(); // the pointer is gone already
          }
          d.frame = requestAnimationFrame(tick);
        }
        update(d);
      };
      const onUp = (ev: PointerEvent) => {
        const d = drag.current;
        if (!d || ev.pointerId !== d.pointerId) return;
        d.stop();
        if (!d.live) return;
        // The click that follows the release is not one on the bar.
        const swallow = (c: Event) => {
          c.preventDefault();
          c.stopPropagation();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        if (d.mode !== "link") return now.current.commit(d.id, d.key, d.from, d.to);
        now.current.onLink(null);
        if (d.over) now.current.onLinked(d.id, d.over);
      };
      const onLost = (ev: PointerEvent) => {
        if (ev.pointerId === drag.current?.pointerId) cancel();
      };
      const onKey = (ev: globalThis.KeyboardEvent) => {
        if (ev.key !== "Escape" || !drag.current?.live) return;
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      };
      const stop = () => {
        cancelAnimationFrame(drag.current?.frame ?? 0);
        drag.current = null;
        delete grid.dataset.dragging;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onLost);
        grid.removeEventListener("lostpointercapture", onLost);
        window.removeEventListener("keydown", onKey, true);
      };
      const from = datesOf(it);
      drag.current = { id, key: it.key, mode, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, day0: dayAt(e.clientX), from, to: from, over: null, live: false, frame: 0, stop };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onLost);
      grid.addEventListener("lostpointercapture", onLost);
      window.addEventListener("keydown", onKey, true);
    },
    [cancel],
  );

  return onPointerDown;
}
