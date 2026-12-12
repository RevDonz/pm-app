"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dayNumber, daysIn, PX_PER_DAY, type DateRange, type GanttZoom } from "@/lib/gantt";
import { addDays } from "@/lib/wib";

/** The drawn window moves in steps of this many px, so most scroll ticks set no state. */
const STEP = 512;
/** Where "Hari ini" lands: a quarter into the visible timeline, with more of the future than of the past. */
const TODAY_AT = 0.25;

/** The visible part of the timeline: what the sticky left panel does not cover. */
const visibleWidth = (box: HTMLElement) => Math.max(0, box.clientWidth - (box.querySelector<HTMLElement>("[data-gantt-corner]")?.offsetWidth ?? 0));

/**
 * The timeline's sideways scroll. It remembers the date at the left edge, not the pixels: a new scale or a
 * range that grows to the left keeps that date in place. Opens on today.
 *
 * Returns the range stretched to fill the box (a short project at the Bulan scale) and the window to draw.
 */
export function useTimelineScroll(base: DateRange, zoom: GanttZoom, today: string) {
  const scroller = useRef<HTMLDivElement>(null);
  const px = PX_PER_DAY[zoom];
  const [win, setWin] = useState({ left: 0, right: 4 * STEP, width: 0 });
  const days = Math.max(daysIn(base), Math.ceil(win.width / px));
  const range = useMemo<DateRange>(() => ({ start: base.start, end: addDays(base.start, days - 1) }), [base.start, days]);
  const first = dayNumber(range.start);

  /** The day at the left edge (with its fraction); null until the timeline is first laid out. */
  const edge = useRef<number | null>(null);
  /** The scrollLeft that `edge` stands for. A position the browser cut short is not the user's choice. */
  const at = useRef(0);
  const drawn = useRef(win);
  const todayNow = useRef(today);
  useLayoutEffect(() => {
    todayNow.current = today;
  }, [today]);

  const measure = useCallback((box: HTMLElement) => {
    const width = visibleWidth(box);
    const left = Math.max(0, (Math.floor(box.scrollLeft / STEP) - 1) * STEP);
    const right = (Math.ceil((box.scrollLeft + width) / STEP) + 1) * STEP;
    const was = drawn.current;
    if (was.left === left && was.right === right && was.width === width) return;
    drawn.current = { left, right, width };
    setWin(drawn.current);
  }, []);

  const toDay = useCallback(
    (day: number) => {
      const box = scroller.current;
      if (!box) return;
      edge.current = day;
      box.scrollLeft = (day - first) * px;
      at.current = box.scrollLeft;
      measure(box);
    },
    [first, px, measure],
  );
  const toToday = useCallback(() => {
    const box = scroller.current;
    if (box) toDay(Math.max(first, dayNumber(todayNow.current) - (visibleWidth(box) * TODAY_AT) / px));
  }, [toDay, first, px]);

  // First layout, a new scale, a new first day, a longer timeline: back to the same date.
  useLayoutEffect(() => {
    if (edge.current === null) toToday();
    else toDay(edge.current);
  }, [toDay, toToday, days]);

  useEffect(() => {
    const box = scroller.current!;
    const onScroll = () => {
      // Up and down, or our own write.
      if (Math.abs(box.scrollLeft - at.current) < 1) return;
      at.current = box.scrollLeft;
      edge.current = first + box.scrollLeft / px;
      measure(box);
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure(box));
    ro?.observe(box);
    return () => {
      box.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [first, px, measure]);

  return { scroller, range, win, toToday };
}
