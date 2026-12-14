"use client";

import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type Ref } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import type { useItemPatcher } from "@/components/item/useItemPatch";
import { cn } from "@/components/ui/cn";
import { barGeometry, dayNumber, daysIn, drawnWidth, endX, measuredArrows, openingRow, pairKey, PX_PER_DAY, stretchRange, type DateRange, type GanttRow as Row, type GanttZoom } from "@/lib/gantt";
import { addRelation } from "@/lib/relations";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Relation, Status } from "@/lib/types";
import { useSameMap } from "@/lib/useSameMap";
import { DependencyLine, type DependencyLineHandle } from "./DependencyHandle";
import { GanttArrows } from "./GanttArrows";
import { GanttAxis, GanttBackdrop, ganttHeader } from "./GanttAxis";
import { GanttRow } from "./GanttBar";
import { GanttCorner, ganttRowHeight, GANTT_VARS } from "./GanttLeftPanel";
import { GANTT_EDIT_HINT, GANTT_HINT } from "./hints";
import { useBarDrag } from "./useBarDrag";
import { useBarKeyboard } from "./useBarKeyboard";
import { GANTT_STOP, useSchedule } from "./useSchedule";
import { useTimelineScroll } from "./useTimelineScroll";

const OVERSCAN = 10;
/** The arrows are drawn for whole blocks of this many rows, so they are not worked out again at every row scrolled. */
const ROW_STEP = 8;

export interface GanttTimelineHandle {
  /** "Hari ini": sideways to today, and up or down to the first task of today. */
  showToday: () => void;
  /** Brings the task's row and bar into view with the next change of the rows. */
  reveal: (id: string) => void;
  /** Focuses its bar then too. */
  focus: (id: string) => void;
}

export interface GanttTimelineProps {
  project: Project;
  sync: ProjectSync;
  patch: ReturnType<typeof useItemPatcher>;
  /** Dates can be changed here (canEditGantt). */
  editable: boolean;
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
  /** Some arrows in view are left out (the limit). */
  onTruncated: (truncated: boolean) => void;
  ref?: Ref<GanttTimelineHandle>;
}

/**
 * The scroll box: the left panel (sticky) and the timeline as one list of rows, so both share one virtualiser.
 * Sideways only the window around what is in view is drawn (useTimelineScroll).
 */
export function GanttTimeline({ project, sync, patch, editable, rows, base: saved, zoom, today, narrow, statuses, members, relations, blockedBy, conflictWith, conflictPairs, hrefFor, onOpen, onTruncated, ref }: GanttTimelineProps) {
  const grid = useRef<HTMLDivElement>(null);
  const hintId = useId();
  /** What the live region says; the number makes the same words said twice two different texts. */
  const [said, setSaid] = useState({ text: "", n: 0 });
  const say = useCallback((text: string) => setSaid((was) => ({ text, n: was.n + 1 })), []);
  /** A task whose row may move with the next render: it is brought back into view. */
  const revealed = useRef<string | null>(null);
  const onSaving = useCallback((id: string) => void (revealed.current = id), []);
  const { drafts, setDraft, commit, held } = useSchedule({ sync, patch, onSaving, onSaved: say });
  // The timeline grows with a bar dragged past its end.
  const base = useMemo(() => [...drafts.values()].reduce((r, d) => stretchRange(r, d, today), saved), [drafts, saved, today]);
  const { scroller, range, win, toToday, reveal, dayAt, scrollBy } = useTimelineScroll(base, zoom, today);
  const width = daysIn(range) * PX_PER_DAY[zoom];
  const rowHeight = ganttRowHeight(narrow);
  const header = ganttHeader(zoom);

  // --- the tab stop: one for the whole grid, the last focused bar, at first the topmost one in sight. Its row
  // stays mounted wherever the list is scrolled to; when its task goes, the one now in its place takes over.
  const [stop, setStop] = useState<{ id: string; at: number } | null>(null);
  const freshIndex = useMemo(() => new Map(rows.map((r, i) => [r.item.id, i])), [rows]);
  const rowIndex = useSameMap(freshIndex);
  const pinned = stop ? (rowIndex.get(stop.id) ?? Math.min(stop.at, rows.length - 1)) : null;
  const rangeExtractor = useCallback(
    (r: Range) => {
      const shown = defaultRangeExtractor(r);
      if (pinned === null || shown.includes(pinned)) return shown;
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
  // In this order: getVirtualItems() is what brings `range` up to date.
  const mounted = virtualizer.getVirtualItems();
  const shown = virtualizer.range ?? { startIndex: 0, endIndex: 0 };
  // Not range.startIndex: the sticky header covers the first rows of the range.
  const stopIndex = pinned ?? Math.min(Math.ceil((virtualizer.scrollOffset ?? 0) / rowHeight), rows.length - 1);

  /** The grid holds the focus (also after the focused bar was removed, until the user moves on). */
  const focusInside = useRef(false);
  /** A key moved the tab stop: focus it once it is on the page. */
  const moveFocus = useRef(false);

  // --- showing a row: up and down here, sideways through useTimelineScroll.
  const showRow = useCallback(
    (index: number, place: "nearest" | "top") => {
      const box = scroller.current;
      if (!box) return;
      const y = index * rowHeight;
      const room = box.clientHeight - header;
      if (y >= box.scrollTop && y + rowHeight <= box.scrollTop + room) return;
      // "top": with the row before it still in sight.
      if (place === "top" || y < box.scrollTop) box.scrollTop = Math.max(0, y - rowHeight);
      else box.scrollTop = y + rowHeight - room;
    },
    [scroller, rowHeight, header],
  );
  const showToday = () => {
    toToday();
    showRow(openingRow(rows, today), "top");
  };
  useImperativeHandle(ref, () => ({
    showToday,
    reveal: onSaving,
    focus: (id) => {
      setStop({ id, at: 0 });
      moveFocus.current = true;
    },
  }));
  const open = useRef(showToday);
  useLayoutEffect(() => open.current(), []); // once, on the first layout: never on a live change or a new scale

  useLayoutEffect(() => {
    const move = moveFocus.current;
    moveFocus.current = false;
    // Its row went away or moved in the page: the browser leaves the focus on <body>.
    if (!move && !(focusInside.current && document.activeElement === document.body)) return;
    grid.current?.querySelector<HTMLElement>('[data-gantt-bar][tabindex="0"]')?.focus({ preventScroll: true });
    if (move) showRow(stopIndex, "nearest");
  });
  useLayoutEffect(() => {
    const id = revealed.current;
    const index = id === null ? undefined : rowIndex.get(id);
    revealed.current = null;
    if (index === undefined) return;
    showRow(index, "nearest");
    const g = bars.get(id!);
    if (g) reveal(g.x, drawnWidth(g));
  });

  // --- changing dates: drag (useBarDrag) and keys (useBarKeyboard) make drafts, useSchedule saves them.
  const itemOf = (id: string) => rows[rowIndex.get(id) ?? -1]?.item;
  const keys = useBarKeyboard({ editable, itemOf, drafts, setDraft, commit });
  const line = useRef<DependencyLineHandle>(null);
  /** The bar a dependency would be dropped on. */
  const [linkOver, setLinkOver] = useState<string | null>(null);
  const onPointerDown = useBarDrag({
    editable,
    scroller,
    header,
    dayAt,
    scrollBy,
    itemOf,
    grab: (id) => {
      keys.flush(); // a change by keyboard goes first
      return held(id) || isTempItem({ id }) ? undefined : sync.getState().items.get(id);
    },
    setDraft,
    commit,
    onLink: (l) => {
      setLinkOver(l?.over ?? null);
      const from = l && bars.get(l.from);
      if (!from) return line.current?.draw(null);
      const r = grid.current!.getBoundingClientRect();
      line.current?.draw({ x0: endX(from), y0: (rowIndex.get(l.from)! + 0.5) * rowHeight, x: (dayAt(l.x) - dayNumber(range.start)) * PX_PER_DAY[zoom], y: l.y - r.top });
    },
    onLinked: async (from, to) => {
      const [a, b] = [itemOf(from), itemOf(to)];
      if (!a || !b) return;
      const out = await addRelation(sync, { projectId: project.id, itemId: from, otherId: to, kind: "blocks" });
      if (out.ok) say(`${a.key} sekarang memblokir ${b.key}.`);
      else showSnackbar({ text: out.message, focusFallback: GANTT_STOP });
    },
  });
  function onFocus(e: FocusEvent<HTMLDivElement>) {
    focusInside.current = true;
    const row = e.target.closest<HTMLElement>("[data-gantt-row]");
    const id = row?.dataset.itemId;
    if (id && stop?.id !== id) setStop({ id, at: Number(row.dataset.ganttRow) });
  }
  function onBlur(e: FocusEvent<HTMLDivElement>) {
    // Another window or tab in front is not leaving the grid: the browser gives the focus back afterwards.
    if (!e.currentTarget.contains(e.relatedTarget) && document.hasFocus()) focusInside.current = false;
    keys.flush();
  }
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const id = (e.target as HTMLElement).dataset.ganttBar;
    if (id === undefined || keys.onKeyDown(e, id)) return;
    if (e.key === "Enter") keys.flush(); // the panel opens on what is on screen
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const to = { ArrowUp: stopIndex - 1, ArrowDown: stopIndex + 1, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    keys.flush();
    const at = Math.max(0, Math.min(to, rows.length - 1));
    moveFocus.current = true;
    setStop({ id: rows[at].item.id, at });
    const g = bars.get(rows[at].item.id);
    if (g) reveal(g.x, drawnWidth(g));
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
  // A bar being moved takes its arrows along.
  const geometry = useCallback(
    (id: string) => {
      const draft = drafts.get(id);
      return draft ? barGeometry(draft, range, zoom) : (bars.get(id) ?? null);
    },
    [drafts, bars, range, zoom],
  );
  const top = Math.max(0, Math.floor((shown.startIndex - ROW_STEP) / ROW_STEP)) * ROW_STEP * rowHeight;
  const bottom = Math.min(rows.length, Math.ceil((shown.endIndex + 1 + ROW_STEP) / ROW_STEP) * ROW_STEP) * rowHeight;
  const right = Math.min(win.right, width);
  const viewport = useMemo(() => ({ top, bottom, left: win.left, right }), [top, bottom, win.left, right]);
  const { arrows, truncated } = useMemo(
    () => measuredArrows({ relations: relations.values(), rowIndex, geometry, viewport, rowHeight, conflict: (a, b) => conflictPairs.has(pairKey(a, b)) }),
    [relations, rowIndex, geometry, viewport, rowHeight, conflictPairs],
  );

  useEffect(() => onTruncated(truncated), [onTruncated, truncated]);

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
            <div ref={grid} role="grid" aria-label="Task terjadwal" aria-rowcount={rows.length} aria-colcount={2} onPointerDown={onPointerDown} onFocus={onFocus} onBlur={onBlur} onKeyDown={onKeyDown} className="absolute inset-0 data-[dragging=end]:cursor-ew-resize data-[dragging=link]:cursor-crosshair data-[dragging=move]:cursor-grabbing data-[dragging=start]:cursor-ew-resize">
              {mounted.map(({ index }) => {
                const { item, depth, parentKey } = rows[index];
                const draft = drafts.get(item.id);
                return (
                  <GanttRow
                    key={item.id}
                    item={item}
                    depth={depth}
                    parentKey={parentKey}
                    parentAbove={depth === 1 ? parentOf(rows, index) : undefined}
                    index={index}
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
                    tabStop={index === stopIndex}
                    hintId={hintId}
                    editable={editable && !isTempItem(item)}
                    draftStart={draft && (draft.start_date ?? "")}
                    draftDue={draft && (draft.due_date ?? "")}
                    linkOver={linkOver === item.id}
                  />
                );
              })}
            </div>
            <div className="pointer-events-none absolute inset-y-0 left-[var(--gantt-panel)] right-0 overflow-x-clip">
              <GanttArrows arrows={arrows} viewport={viewport} />
              {editable && <DependencyLine ref={line} />}
            </div>
          </div>
        </div>
      </div>
      <p id={hintId} className="sr-only">
        {editable ? GANTT_EDIT_HINT : GANTT_HINT}
      </p>
      <p role="status" data-gantt-live="" className="sr-only">
        {said.text}
        {said.n % 2 === 1 && "\u00a0"}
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
