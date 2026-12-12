"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dayNumber, daysIn, PX_PER_DAY, type DateRange, type GanttZoom } from "@/lib/gantt";
import { addDays } from "@/lib/wib";

/** The drawn window moves in steps of this many px, so most scroll ticks set no state. */
const STEP = 512;
/** Where "Hari ini" lands: a quarter into the visible timeline, with more of the future than of the past. */
const TODAY_AT = 0.25;

const panelWidth = (box: HTMLElement) => box.querySelector<HTMLElement>("[data-gantt-corner]")?.offsetWidth ?? 0;
/** The visible part of the timeline: what the sticky left panel does not cover. */
const visibleWidth = (box: HTMLElement) => Math.max(0, box.clientWidth - panelWidth(box));

/**
 * The timeline's sideways scroll; the only writer of `scrollLeft`. Opens on today. A range that grows to the
 * left keeps the dates where they are on screen; a new scale keeps today in place when it is in view, else the
 * date in the middle.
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

  /** The layout on screen: its first day and scale, null until it is first laid out. */
  const laid = useRef<{ first: number; px: number } | null>(null);
  /** Where it is scrolled to, and where it was meant to: the browser cuts short a position past the end. */
  const at = useRef(0);
  const want = useRef(0);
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

  const write = useCallback(
    (x: number) => {
      const box = scroller.current;
      if (!box) return;
      want.current = Math.max(0, x);
      box.scrollLeft = want.current;
      at.current = box.scrollLeft;
      measure(box);
    },
    [measure],
  );
  /** Puts the middle of `day` a quarter into the visible timeline. */
  const toDay = useCallback((day: number) => write((day + 0.5 - first) * px - visibleWidth(scroller.current!) * TODAY_AT), [write, first, px]);
  const toToday = useCallback(() => toDay(dayNumber(todayNow.current)), [toDay]);

  useLayoutEffect(() => {
    const was = laid.current;
    laid.current = { first, px };
    if (!was) return toToday();
    // Only longer or shorter: what the browser may have cut short fits now.
    if (was.px === px) return write(was.first === first ? want.current : at.current + (was.first - first) * px);
    const width = visibleWidth(scroller.current!);
    const now = dayNumber(todayNow.current) + 0.5;
    const x = (now - was.first) * was.px - at.current;
    const [day, offset] = x >= 0 && x <= width ? [now, x] : [was.first + (at.current + width / 2) / was.px, width / 2];
    write((day - first) * px - offset);
  }, [write, toToday, first, px, days]);

  useEffect(() => {
    const box = scroller.current!;
    const onScroll = () => {
      // Up and down, or our own write.
      if (Math.abs(box.scrollLeft - at.current) < 1) return;
      at.current = want.current = box.scrollLeft;
      measure(box);
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure(box));
    ro?.observe(box);
    return () => {
      box.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [measure]);

  /** Scrolls only if the stretch from `x` (`w` px wide) is out of sight, or nearly. */
  const reveal = useCallback(
    (x: number, w: number) => {
      const width = visibleWidth(scroller.current!);
      const seen = Math.min(x + w, at.current + width) - Math.max(x, at.current);
      if (seen < Math.min(w, 48)) write(x - width * TODAY_AT);
    },
    [write],
  );

  /** The day (with its fraction) under a pointer. */
  const dayAt = useCallback((clientX: number) => {
    const box = scroller.current!;
    const { first, px } = laid.current!;
    return first + (clientX - box.getBoundingClientRect().left - box.clientLeft - panelWidth(box) + box.scrollLeft) / px;
  }, []);
  const scrollBy = useCallback((dx: number) => write(scroller.current!.scrollLeft + dx), [write]);

  return { scroller, range, win, toToday, reveal, dayAt, scrollBy };
}
