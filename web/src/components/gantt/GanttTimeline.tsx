"use client";

import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type Ref } from "react";
import { cn } from "@/components/ui/cn";
import { barGeometry, daysIn, measuredArrows, pairKey, PX_PER_DAY, type DateRange, type GanttRow as Row, type GanttZoom } from "@/lib/gantt";
import type { Item, Member, Relation, Status } from "@/lib/types";
import { useSameMap } from "@/lib/useSameMap";
import { GanttArrows } from "./GanttArrows";
import { GanttAxis, GanttBackdrop, ganttHeader } from "./GanttAxis";
import { GanttRow } from "./GanttBar";
import { GanttCorner, ganttRowHeight, GANTT_VARS } from "./GanttLeftPanel";
import { useTimelineScroll } from "./useTimelineScroll";

const OVERSCAN = 10;
/** The arrows are drawn for whole blocks of this many rows, so they are not worked out again at every row scrolled. */
const ROW_STEP = 8;
export const ARROWS_TRUNCATED = "Sebagian panah tidak ditampilkan. Persempit filter.";

export interface GanttTimelineHandle {
  toToday: () => void;
}

export interface GanttTimelineProps {
  rows: Row[];
  /** ganttRange of the rows. */
  base: DateRange;
  zoom: GanttZoom;
  today: string;
  narrow: boolean;
  statuses: ReadonlyMap<string, Status>;
  members: Map<string, Member>;
  relations: ReadonlyMap<string, Relation>;
  blockedBy: ReadonlyMap<string, string>;
  conflictWith: ReadonlyMap<string, string>;
  conflictPairs: ReadonlyMap<string, true>;
  hrefFor: (item: Item) => string;
  onOpen?: (item: Item) => void;
  ref?: Ref<GanttTimelineHandle>;
}

/**
 * The scroll box: the left panel (sticky) and the timeline as one list of rows, so both share one virtualiser.
 * Sideways only the window around what is in view is drawn (useTimelineScroll).
 */
export function GanttTimeline({ rows, base, zoom, today, narrow, statuses, members, relations, blockedBy, conflictWith, conflictPairs, hrefFor, onOpen, ref }: GanttTimelineProps) {
  const list = useRef<HTMLUListElement>(null);
  const { scroller, range, win, toToday } = useTimelineScroll(base, zoom, today);
  useImperativeHandle(ref, () => ({ toToday }), [toToday]);
  const width = daysIn(range) * PX_PER_DAY[zoom];
  const rowHeight = ganttRowHeight(narrow);
  const header = ganttHeader(zoom);

  // --- focus: the focused bar's row stays mounted wherever the list is scrolled to.
  const [focused, setFocused] = useState<{ id: string; at: number } | null>(null);
  const freshIndex = useMemo(() => new Map(rows.map((r, i) => [r.item.id, i])), [rows]);
  const rowIndex = useSameMap(freshIndex);
  const pinned = focused ? (rowIndex.get(focused.id) ?? Math.min(focused.at, rows.length - 1)) : null;
  const rangeExtractor = useCallback(
    (r: Range) => {
      const shown = defaultRangeExtractor(r);
      if (pinned === null || pinned < 0 || shown.includes(pinned)) return shown;
      return [...shown, pinned].sort((a, b) => a - b);
    },
    [pinned],
  );
  // eslint-disable-next-line react-hooks/incompatible-library -- its functions are called in this render only, never passed on or memoised
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    getItemKey: (i) => rows[i].item.id,
    overscan: OVERSCAN,
    scrollMargin: header,
    rangeExtractor,
  });
  useLayoutEffect(() => virtualizer.measure(), [virtualizer, rowHeight]);
  useLayoutEffect(() => {
    // Its task is gone or moved (the browser leaves the focus on <body>): to the same task, else to the one now in its place.
    if (pinned === null || document.activeElement !== document.body) return;
    list.current?.querySelector<HTMLElement>(`[data-gantt-row="${pinned}"] [data-gantt-bar]`)?.focus({ preventScroll: true });
  }, [rows, pinned]);
  function onFocus(e: FocusEvent<HTMLUListElement>) {
    const row = e.target.closest<HTMLElement>("[data-gantt-row]");
    if (row?.dataset.itemId) setFocused({ id: row.dataset.itemId, at: Number(row.dataset.ganttRow) });
  }
  function onBlur(e: FocusEvent<HTMLUListElement>) {
    // Another window or tab in front is not leaving the list: the browser gives the focus back afterwards.
    if (!e.currentTarget.contains(e.relatedTarget) && document.hasFocus()) setFocused(null);
  }

  // --- arrows: worked out again only for other dates, rows, relations or another window.
  const freshSpans = useMemo(() => new Map(rows.map(({ item }) => [item.id, `${item.start_date ?? ""}|${item.due_date ?? ""}`])), [rows]);
  const spans = useSameMap(freshSpans);
  const bars = useMemo(
    () =>
      new Map(
        [...spans].map(([id, text]) => {
          const [start_date, due_date] = text.split("|").map((d) => d || null);
          return [id, barGeometry({ start_date, due_date }, range, zoom)];
        }),
      ),
    [spans, range, zoom],
  );
  const shown = virtualizer.range ?? { startIndex: 0, endIndex: 0 };
  const top = Math.max(0, Math.floor((shown.startIndex - ROW_STEP) / ROW_STEP)) * ROW_STEP * rowHeight;
  const bottom = Math.min(rows.length, Math.ceil((shown.endIndex + 1 + ROW_STEP) / ROW_STEP) * ROW_STEP) * rowHeight;
  const right = Math.min(win.right, width);
  const viewport = useMemo(() => ({ top, bottom, left: win.left, right }), [top, bottom, win.left, right]);
  const { arrows, truncated } = useMemo(
    () => measuredArrows({ relations: relations.values(), rowIndex, geometry: (id) => bars.get(id) ?? null, viewport, rowHeight, conflict: (a, b) => conflictPairs.has(pairKey(a, b)) }),
    [relations, rowIndex, bars, viewport, rowHeight, conflictPairs],
  );

  const axis = { rangeStart: range.start, rangeEnd: range.end, zoom, left: win.left, right, today };
  return (
    <div className="relative flex min-h-0 flex-col">
      <div
        ref={scroller}
        data-gantt-scroller=""
        // A bar focused with Tab stops clear of the header and the left panel.
        style={{ scrollPaddingTop: header }}
        className={cn(
          GANTT_VARS,
          "relative isolate min-h-60 overflow-auto overscroll-x-contain rounded-b-card bg-surface [overflow-anchor:none] [scroll-padding-left:calc(var(--gantt-panel)_+_8px)] [scroll-padding-right:8px]",
          "[scrollbar-color:var(--border-strong)_transparent] [scrollbar-width:thin] max-md:max-h-[calc(100dvh-7rem-var(--sysbar-h,0px))]",
        )}
      >
        <div className="relative" style={{ width: `calc(var(--gantt-panel) + ${width}px)` }}>
          <div className="sticky top-0 z-30 flex bg-surface" style={{ height: header }}>
            <GanttCorner />
            <GanttAxis {...axis} />
          </div>
          <div className="relative" style={{ height: rows.length * rowHeight }}>
            <GanttBackdrop {...axis} />
            <ul ref={list} aria-label="Task terjadwal" onFocus={onFocus} onBlur={onBlur} className="absolute inset-0">
              {virtualizer.getVirtualItems().map(({ index }) => {
                const { item, depth, parentKey } = rows[index];
                return (
                  <GanttRow
                    key={item.id}
                    item={item}
                    depth={depth}
                    parentKey={parentKey}
                    parentAbove={depth === 1 ? parentOf(rows, index) : undefined}
                    index={index}
                    count={rows.length}
                    height={rowHeight}
                    status={statuses.get(item.status_id)}
                    members={members}
                    rangeStart={range.start}
                    rangeEnd={range.end}
                    zoom={zoom}
                    blockedBy={blockedBy.get(item.id)}
                    conflictWith={conflictWith.get(item.id)}
                    href={hrefFor(item)}
                    onOpen={onOpen}
                  />
                );
              })}
            </ul>
            <div className="pointer-events-none absolute inset-y-0 left-[var(--gantt-panel)] right-0 overflow-x-clip">
              <GanttArrows arrows={arrows} viewport={viewport} />
            </div>
          </div>
        </div>
      </div>
      {/* Over the box, not above it: a line that came and went would resize the list, and with it the number of arrows. */}
      <p role="status" className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4 empty:hidden">
        {truncated && <span className="rounded-control border border-border bg-surface px-3 py-2 text-sm text-text shadow-card">{ARROWS_TRUNCATED}</span>}
      </p>
    </div>
  );
}

/** The key of the parent an indented row sits under: the nearest top-level row above it. */
function parentOf(rows: Row[], index: number): string {
  let i = index;
  while (i > 0 && rows[i].depth === 1) i--;
  return rows[i].item.key;
}
