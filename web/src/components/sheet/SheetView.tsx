"use client";

import { useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react";
import { defaultInterceptor, useMoveItem } from "@/components/board/useMoveItem";
import { EmptyProject } from "@/components/board/EmptyProject";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import { useItemPatcher } from "@/components/item/useItemPatch";
import { sortListRows, type ListViewProps } from "@/components/list/ListView";
import { cn } from "@/components/ui/cn";
import { compareItems, sortedStatuses } from "@/lib/board";
import type { Cycle, Item, Label } from "@/lib/types";
import { useLayoutReady } from "@/lib/useLayoutReady";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { useSameMap } from "@/lib/useSameMap";
import { nextHeaderSort, SHEET_COLUMN, sheetTemplate, type SheetColumnId } from "./columns";
import { gridMove, isGridKey, sheetRange } from "./gridNav";
import { frozenClass, SheetRow, type SheetLookup } from "./SheetRow";
import { CellEditor, type Bounds } from "./CellEditor";
import { useCellEdit, type CommitThen, type EditedCell } from "./useCellEdit";
import { useSheetColumns } from "./useSheetColumns";

const OVERSCAN = 10;
const HEADER = "header";
const TAB_STOP = '[data-sheet-cell][tabindex="0"]';
const NO_CYCLES: ReadonlyMap<string, Cycle> = new Map();
const NO_MODULES: NonNullable<ListViewProps["modules"]> = new Map();

/** The sheet's own measures, shared with its skeleton: the frozen columns change with the screen. */
export const SHEET_VARS = "[--sheet-key:72px] [--sheet-title:200px] md:[--sheet-key:96px] md:[--sheet-title:192px] lg:[--sheet-key:112px] lg:[--sheet-title:280px]";
/** Row height: 40 px, 44 px on phones (touch). */
export const sheetRowHeight = (narrow: boolean) => (narrow ? 44 : 40);

/** ListView's props plus what the extra columns name. */
export interface SheetViewProps extends Omit<ListViewProps, "cycle" | "module"> {
  labels: Label[];
  cycles?: ReadonlyMap<string, Cycle>;
  userId: string;
}

/**
 * The grid's tab stop, by task and column rather than by position: whatever a remote change, a sort or a
 * filter does to the rows, it stays on the same task. `at` and `colAt` are where it was last seen, for when
 * that task or column goes away.
 */
interface Active {
  /** null: never focused yet (the first task). HEADER: the header row. */
  row: string | null;
  at: number;
  col: SheetColumnId;
  colAt: number;
}

/** `a` for the rows and columns of this render: the neighbour takes over from a task or column that is gone. */
function settle(a: Active, rows: readonly Item[], indexOf: ReadonlyMap<string, number>, columns: readonly SheetColumnId[]): Active {
  let { row, at, col, colAt } = a;
  if (row !== null && row !== HEADER) {
    const i = indexOf.get(row);
    if (i !== undefined) at = i;
    else if (rows.length === 0) {
      row = HEADER;
      at = -1;
    } else {
      at = Math.min(at, rows.length - 1);
      row = rows[at].id;
    }
  }
  const c = columns.indexOf(col);
  if (c >= 0) colAt = c;
  else {
    colAt = Math.min(colAt, columns.length - 1);
    col = columns[colAt];
  }
  return row === a.row && at === a.at && col === a.col && colAt === a.colAt ? a : { row, at, col, colAt };
}

/**
 * Tabel (spec §5.2): the board's tasks as a spreadsheet-like ARIA grid. Rows are virtualised (fixed height,
 * at most 60 in the DOM), columns are the user's own choice (Kolom) and the header sorts through `sort=`.
 * The grid is one tab stop; arrows, Home/End and Ctrl+Home/End move inside it, header included.
 * Enter, F2 or a click on the selected cell edits it (useCellEdit, CellEditor); on phones and touch a tap.
 */
export function SheetView({
  project,
  sync,
  dropInterceptor = defaultInterceptor,
  userId,
  statuses,
  items,
  members,
  labels,
  cycles: freshCycles = NO_CYCLES,
  modules: freshModules = NO_MODULES,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  readOnly = false,
  sort,
  onSortChange,
  filtered = false,
  noMatches,
  createdNotice,
  meta,
}: SheetViewProps) {
  const narrow = useMediaQuery("(max-width: 767px)");
  const { columns } = useSheetColumns(userId, project.id);
  const ordered = useMemo(() => sortedStatuses(statuses), [statuses]);
  const target = ordered.find((s) => s.category === "unstarted") ?? null;
  const input = useRef<HTMLInputElement | null>(null);
  useNewTaskHotkey(() => input.current);

  // New Maps with every event of the project: kept while their entries are the same, or every row would render again.
  const cycles = useSameMap(freshCycles);
  const modules = useSameMap(freshModules);
  const lookup = useMemo<SheetLookup>(
    () => ({
      statuses: new Map(statuses.map((s) => [s.id, s])),
      members: new Map(members.map((m) => [m.id, m])),
      labels: new Map(labels.map((l) => [l.id, l])),
      cycles,
      modules,
    }),
    [statuses, members, labels, cycles, modules],
  );
  const rows = useMemo(() => {
    const order = new Map(ordered.map((s, i) => [s.id, i]));
    const rank = (it: Item) => order.get(it.status_id) ?? 0;
    // Without a sort: the board's own order, column by column.
    const list = [...items.values()].sort((a, b) => rank(a) - rank(b) || compareItems(a, b));
    return sort ? sortListRows(list, sort, rank, (it) => lookup.members.get(it.assignee_ids[0])?.name ?? "") : list;
  }, [items, ordered, sort, lookup]);
  const indexOf = useMemo(() => new Map(rows.map((it, i) => [it.id, i])), [rows]);

  const [active, setActive] = useState<Active>({ row: null, at: 0, col: "key", colAt: 0 });
  const stop = settle(active, rows, indexOf, columns);
  if (stop !== active) setActive(stop);
  /** The row of the tab stop; -1 is the header. */
  const stopIndex = stop.row === HEADER || rows.length === 0 ? -1 : stop.row === null ? 0 : stop.at;

  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const rowHeight = sheetRowHeight(narrow);
  const quickAdd = !readOnly;
  // The header and the quick add stay at the top of the scroll box; the rows begin under them.
  const addHeight = quickAdd ? (narrow ? 56 : 48) : 0;
  const top = rowHeight + addHeight;

  const rangeExtractor = useCallback((r: Range) => sheetRange(r, stopIndex < 0 ? null : stopIndex), [stopIndex]);
  // eslint-disable-next-line react-hooks/incompatible-library -- its functions are called in this render only, never passed on or memoised
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    getItemKey: (i) => rows[i].id,
    overscan: OVERSCAN,
    scrollMargin: top,
    rangeExtractor,
  });
  useLayoutEffect(() => virtualizer.measure(), [virtualizer, rowHeight]);
  useLayoutReady("spreadsheet", virtualizer.getVirtualItems().length > 0);
  useLayoutEffect(() => watchSideways(scroller.current!), []);

  // --- focus: the tab stop's element may mount, move or go away with any render.
  /** The grid holds the focus (also after the focused element was removed, until the user moves on). */
  const focusInside = useRef(false);
  /** A key moved the tab stop: focus it once it is on the page. */
  const moveFocus = useRef(false);
  /** An editor opened on the tab stop's cell: bring the cell into view, the focus is the editor's. */
  const showCell = useRef(false);
  const lastIndex = useRef(stopIndex);

  // --- editing
  const focusStop = () => grid.current?.querySelector<HTMLElement>(TAB_STOP)?.focus({ preventScroll: true });
  /** Once the click or the closing dialog is done with the focus: nowhere means back to the cell. */
  const focusIfLost = () =>
    void requestAnimationFrame(() =>
      setTimeout(() => {
        if (document.activeElement === document.body) focusStop();
      }, 0),
    );
  const onEditorClose = (cell: EditedCell, then: CommitThen) => {
    // A click elsewhere has the focus; on empty space nothing has, and it comes back to the cell.
    if (then === "none") return focusIfLost();
    const at = indexOf.get(cell.itemId);
    if (then === "next" || then === "prev") {
      const step = then === "next" ? 1 : -1;
      for (let c = columns.indexOf(cell.col) + step; c >= 0 && c < columns.length; c += step)
        if (SHEET_COLUMN[columns[c]].editable) return openCell(cell.itemId, columns[c]);
    }
    moveFocus.current = true;
    const colAt = Math.max(0, columns.indexOf(cell.col));
    if (then === "down" && at !== undefined) {
      const below = Math.min(at + 1, rows.length - 1);
      setActive({ row: rows[below].id, at: below, col: cell.col, colAt });
    } else if (at !== undefined) setActive({ row: cell.itemId, at, col: cell.col, colAt });
    // Its row is filtered away or gone: the tab stop already moved on to the neighbour.
  };
  const edit = useCellEdit({ sync, patch: useItemPatcher(sync), move: useMoveItem(project, sync, dropInterceptor), readOnly, phone: narrow, onClose: onEditorClose, onMoved: focusIfLost });
  const editing = edit.editing !== null;
  function openCell(itemId: string, col: SheetColumnId) {
    if (!edit.open(itemId, col)) {
      // The open editor has something to fix first: back to it.
      if (edit.editing && !edit.busy) document.querySelector<HTMLElement>("[data-sheet-editor] input")?.focus();
      return;
    }
    showCell.current = true;
    setActive({ row: itemId, at: indexOf.get(itemId) ?? stop.at, col, colAt: columns.indexOf(col) });
  }
  const anchor = () => (edit.editing ? (grid.current?.querySelector<HTMLElement>(`[data-sheet-row="${edit.editing.itemId}"] [data-sheet-cell="${edit.editing.col}"]`) ?? null) : null);
  const bounds = (): Bounds | null => {
    const box = scroller.current;
    const col = edit.editing?.col;
    if (!box || !col) return null;
    const r = box.getBoundingClientRect();
    const frozen = grid.current?.querySelectorAll('[role="columnheader"]')[col === "title" ? 0 : 1]?.getBoundingClientRect().right ?? r.left;
    return { left: frozen, top: r.top + 1 + top, right: r.left + 1 + box.clientWidth, bottom: r.top + 1 + box.clientHeight };
  };

  useLayoutEffect(() => {
    const before = lastIndex.current;
    lastIndex.current = stopIndex;
    const move = moveFocus.current;
    const show = showCell.current;
    moveFocus.current = showCell.current = false;
    if (!move && !focusInside.current && !editing) return;
    const el = grid.current?.querySelector<HTMLElement>(TAB_STOP);
    const box = scroller.current;
    if (!el || !box) return;
    // Its row or column went away (the browser leaves the focus on <body>): the neighbour settle() chose.
    const lost = !editing && (document.activeElement === null || document.activeElement === document.body);
    if (move || lost) el.focus({ preventScroll: true });
    // A change by someone else or a new sort took the focused row elsewhere: follow it, unless it was out of sight already.
    const wasVisible = before < 0 || (before * rowHeight >= box.scrollTop - rowHeight && before * rowHeight < box.scrollTop + box.clientHeight - top);
    if (move || show || ((lost || before !== stopIndex) && wasVisible)) reveal(el);
  });

  function onFocus(e: FocusEvent<HTMLDivElement>) {
    focusInside.current = true;
    const cell = e.target.closest<HTMLElement>("[data-sheet-cell]");
    const row = cell?.closest<HTMLElement>("[data-sheet-row]")?.dataset.sheetRow;
    const col = cell?.dataset.sheetCell as SheetColumnId | undefined;
    if (!row || !col || (stop.row === row && stop.col === col)) return;
    setActive({ row, at: row === HEADER ? -1 : (indexOf.get(row) ?? 0), col, colAt: columns.indexOf(col) });
  }
  function onBlur(e: FocusEvent<HTMLDivElement>) {
    // Another window or tab in front is not leaving the grid: the browser gives the focus back afterwards.
    if (!e.currentTarget.contains(e.relatedTarget) && document.hasFocus()) focusInside.current = false;
  }

  /** Where the pointer went down, and whether that cell was selected already: then this click edits it. */
  const down = useRef({ again: false, x: 0, y: 0 });
  function onClick(e: MouseEvent<HTMLDivElement>) {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-sheet-cell]");
    const row = cell?.closest<HTMLElement>("[data-sheet-row]")?.dataset.sheetRow;
    if (!cell || !row || row === HEADER) return;
    const { again, x, y } = down.current;
    // Dragged over the text to select it (a double click selects a word too, but without moving).
    const selecting = Math.hypot(e.clientX - x, e.clientY - y) > 3 && window.getSelection()?.isCollapsed === false;
    if (narrow || (again && !selecting) || window.matchMedia("(hover: none)").matches) openCell(row, cell.dataset.sheetCell as SheetColumnId);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const cell = e.target as HTMLElement;
    // Only keys on a cell itself: what is typed in a control inside one is that control's.
    if (cell.dataset.sheetCell === undefined || e.altKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
    if ((e.key === "Enter" || e.key === "F2") && stop.row !== null && stop.row !== HEADER && SHEET_COLUMN[stop.col].editable) {
      e.preventDefault();
      if (!e.repeat) openCell(stop.row, stop.col);
      return;
    }
    if (e.key === " " && !(cell instanceof HTMLButtonElement)) {
      e.preventDefault(); // Space would scroll the table away from the cell
      if (cell instanceof HTMLAnchorElement && !e.repeat) cell.click();
      return;
    }
    if (!isGridKey(e.key) || (e.ctrlKey && e.key !== "Home" && e.key !== "End")) return;
    e.preventDefault();
    const next = gridMove({ row: stopIndex + 1, col: stop.colAt }, e.key, { rows: rows.length + 1, cols: columns.length, ctrl: e.ctrlKey });
    const box = scroller.current;
    // The header and the frozen columns are always in view: going to the start shows the start of the rest too.
    if (box && e.key === "Home") {
      box.scrollLeft = 0;
      if (e.ctrlKey) box.scrollTop = 0;
    }
    const at = next.row - 1;
    if (at === stopIndex && next.col === stop.colAt) return reveal(cell);
    moveFocus.current = true;
    setActive({ row: at < 0 ? HEADER : rows[at].id, at, col: columns[next.col], colAt: next.col });
  }

  const { template, minWidth } = useMemo(() => sheetTemplate(columns), [columns]);
  const now = useNow();
  const clock = columns.includes("created_at") || columns.includes("updated_at") ? now : 0;

  return (
    <div data-quick-add-host="" className="flex flex-col gap-3 md:min-h-0 md:flex-1">
      {createdNotice}
      <div className="relative flex min-h-0 flex-col">
        <div
          ref={scroller}
          data-sheet-scroller=""
          // A cell brought into view stops clear of the header, the quick add, the frozen columns and the fade at the right edge.
          style={{ scrollPaddingTop: top, "--sheet-columns": template } as CSSProperties}
          className={cn(
            SHEET_VARS,
            "peer relative isolate min-h-72 overflow-auto overscroll-x-contain rounded-card border border-border bg-surface [container-type:inline-size] [overflow-anchor:none]",
            "max-md:[scroll-padding-right:1.5rem] lg:[scroll-padding-right:1.5rem] [scroll-padding-left:var(--sheet-key)] md:[scroll-padding-left:calc(var(--sheet-key)_+_var(--sheet-title))]",
            "[scrollbar-color:var(--border-strong)_transparent] [scrollbar-width:thin] max-md:max-h-[calc(100dvh-7rem-var(--sysbar-h,0px))]",
          )}
        >
          <div className="relative" style={{ minWidth }}>
            {quickAdd && (
              // Before the grid in the DOM and not a row of it: its own tab stop, its keys are text. The grid is pulled up
              // over its space, and being sticky it stays right under the header.
              <div className="sticky z-20 bg-surface" style={{ top: rowHeight, height: addHeight, marginBottom: -addHeight }}>
                <div className="sticky left-0 flex min-h-full w-[100cqw] items-start gap-3 border-b border-border bg-surface px-2 py-1.5">
                  <QuickAdd
                    label="Tambah task"
                    placeholder="Tambah task… (Enter)"
                    members={members}
                    disabled={quickAddDisabled}
                    inputRef={input}
                    onSubmit={(text) => onQuickAdd(text, target?.id ?? null)}
                    className="min-w-0 max-w-xl flex-1"
                  />
                  {target && (
                    <p className="min-w-0 truncate py-2 text-xs leading-5 text-muted max-lg:hidden">
                      Masuk ke {target.name}.<span className="max-xl:hidden"> Token: !bug !fitur @nama #tinggi req:email</span>
                    </p>
                  )}
                </div>
              </div>
            )}
            <div
              ref={grid}
              role="grid"
              aria-label="Tabel task"
              aria-rowcount={rows.length + 1}
              aria-colcount={columns.length}
              // Letters typed on a cell are not shortcuts (spec §5.2).
              data-shortcut-block=""
              aria-readonly={readOnly || undefined}
              // The edited cell keeps its ring while the editor has the focus (globals.css).
              data-editing={editing || undefined}
              onPointerDown={(e) => {
                down.current = { again: (e.target as HTMLElement).closest("[data-sheet-cell]") === document.activeElement, x: e.clientX, y: e.clientY };
              }}
              onClick={onClick}
              onFocus={onFocus}
              onBlur={onBlur}
              onKeyDown={onKeyDown}
            >
              <div role="rowgroup" className="sticky top-0 z-30">
                <div
                  role="row"
                  aria-rowindex={1}
                  data-sheet-row={HEADER}
                  style={{ height: rowHeight }}
                  className="grid bg-surface text-xs font-semibold uppercase tracking-wide text-muted [grid-template-columns:var(--sheet-columns)]"
                >
                  {columns.map((id) => {
                    const { label, sortKey } = SHEET_COLUMN[id];
                    const dir = sortKey && sort?.key === sortKey ? sort.dir : null;
                    const box = cn("min-w-0 border-b border-border", frozenClass(id));
                    const tabIndex = stopIndex < 0 && stop.col === id ? 0 : -1;
                    const inner = "flex size-full min-w-0 items-center gap-1 whitespace-nowrap px-2 md:px-3";
                    return sortKey ? (
                      <div key={id} role="columnheader" aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"} className={box}>
                        <button
                          type="button"
                          data-sheet-cell={id}
                          tabIndex={tabIndex}
                          onClick={() => onSortChange((latest) => nextHeaderSort(latest, sortKey))}
                          className={cn(inner, "uppercase tracking-wide hover:text-text", dir && "text-text")}
                        >
                          <span className="truncate">{label}</span>
                          {dir === "asc" && <ArrowUp aria-hidden className="size-3 shrink-0" />}
                          {dir === "desc" && <ArrowDown aria-hidden className="size-3 shrink-0" />}
                          {!dir && <ArrowUpDown aria-hidden className="size-3 shrink-0 opacity-50" />}
                        </button>
                      </div>
                    ) : (
                      <div key={id} role="columnheader" data-sheet-cell={id} tabIndex={tabIndex} className={cn(box, inner)}>
                        <span className="truncate">{label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
              {rows.length > 0 && (
                <div role="rowgroup" className="relative" style={{ height: rows.length * rowHeight, marginTop: addHeight }}>
                  {virtualizer.getVirtualItems().map(({ index }) => {
                    const it = rows[index];
                    return (
                      <SheetRow
                        key={it.id}
                        item={it}
                        index={index}
                        height={rowHeight}
                        columns={columns}
                        activeCol={index === stopIndex ? stop.col : null}
                        meta={meta?.get(it.id)}
                        lookup={lookup}
                        href={hrefFor(it)}
                        onOpen={onOpen}
                        now={clock}
                        editing={readOnly ? "none" : narrow ? "button" : "cell"}
                      />
                    );
                  })}
                </div>
              )}
            </div>
            {rows.length === 0 && (
              <div className="sticky left-0 w-[100cqw] p-4 md:py-8" style={{ marginTop: addHeight }}>
                {filtered ? noMatches : <EmptyProject onAdd={() => input.current?.focus()} readOnly={readOnly} />}
              </div>
            )}
          </div>
        </div>
        {/* More columns to the right: a fade over the edge, clear of the scrollbars (watchSideways). At 768–1023 px one
            column fills the room beside the frozen ones, so it steps aside for the focus ring and an open editor. */}
        <div
          aria-hidden
          data-sheet-more=""
          className="pointer-events-none absolute bottom-[calc(1px+var(--sheet-bar-y,0px))] right-[calc(1px+var(--sheet-bar-x,0px))] top-px hidden w-6 rounded-r-card bg-linear-to-l from-overlay/40 to-transparent peer-data-[more-x]:block md:max-lg:peer-has-[[data-sheet-cell]:focus]:hidden md:max-lg:peer-has-[[data-editing]]:hidden [[data-theme=dark]_&]:from-overlay"
        />
      </div>
      <CellEditor edit={edit} lookup={lookup} phone={narrow} anchor={anchor} bounds={bounds} returnFocus={focusStop} />
      <p role="status" data-sheet-live="" className="sr-only">
        {edit.announcement}
      </p>
    </div>
  );
}

/**
 * Keeps `data-scrolled-x` (something is hidden behind the frozen columns) and `data-more-x` (more columns to
 * the right) on the scroll box. Attributes, not state: a scroll tick renders nothing. Also the scrollbars'
 * thickness, on the wrapper, so the fade stays off them.
 */
function watchSideways(box: HTMLDivElement): () => void {
  const update = () => {
    box.toggleAttribute("data-scrolled-x", box.scrollLeft > 0);
    box.toggleAttribute("data-more-x", box.scrollWidth - box.clientWidth - box.scrollLeft > 1);
  };
  const resized = () => {
    const frame = box.parentElement!;
    frame.style.setProperty("--sheet-bar-x", `${Math.max(0, box.offsetWidth - box.clientWidth - 2)}px`);
    frame.style.setProperty("--sheet-bar-y", `${Math.max(0, box.offsetHeight - box.clientHeight - 2)}px`);
    update();
  };
  resized();
  box.addEventListener("scroll", update, { passive: true });
  // The box, and the table in it (a column shown or hidden).
  const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resized);
  ro?.observe(box);
  if (box.firstElementChild) ro?.observe(box.firstElementChild);
  return () => {
    box.removeEventListener("scroll", update);
    ro?.disconnect();
  };
}

/** Scrolls just enough to show `el` (and nothing when it is in view); Element.focus() would centre it. */
function reveal(el: HTMLElement) {
  const box = el.closest<HTMLElement>("[data-sheet-scroller]");
  const cell = el.closest<HTMLElement>('[role="gridcell"], [role="columnheader"]');
  if (!box || !cell) return;
  const { scrollLeft, scrollTop } = box;
  el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  // A sticky cell is always in view on its own axis; the scroll padding makes the browser think otherwise.
  if (cell.getAttribute("role") === "columnheader") box.scrollTop = scrollTop;
  if (getComputedStyle(cell).position === "sticky") box.scrollLeft = scrollLeft;
}
