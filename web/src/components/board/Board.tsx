"use client";

import {
  closestCorners,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MeasuringStrategy,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type ScreenReaderInstructions,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { categoryEmoji, compareItems, fullIndex, isCappedCategory, openColumnIndex, sortedStatuses, visibleCards } from "@/lib/board";
import { COLUMN_DROP_PREFIX, dropTarget, gapIndex, type DropTarget } from "@/lib/dnd";
import type { CardMeta } from "@/lib/subtasks";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Status } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow } from "@/lib/useNow";
import { cn } from "@/components/ui/cn";
import { CardPreview } from "./Card";
import { EmptyProject } from "./EmptyProject";
import { ArchiveColumnDialog } from "./ArchiveColumnDialog";
import { Column } from "./Column";
import { useNewTaskHotkey } from "./QuickAdd";
import { useColumnPages } from "./useColumnPages";
import { isTempItem } from "./useCreateItem";
import { defaultInterceptor, useMoveItem, type DropInterceptor } from "./useMoveItem";

const NO_ITEMS: Item[] = [];

export interface BoardProps {
  project: Project;
  sync: ProjectSync;
  statuses: Status[];
  items: Map<string, Item>;
  members: Member[];
  hrefFor: (item: Item) => string;
  /** Opens a card on a plain click (see Card's onOpen). */
  onOpen?: (item: Item) => void;
  onQuickAdd: (text: string, statusId: string) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** A reload is in flight: the board is not live, so nothing can be moved. */
  resyncing?: boolean;
  /** An archived project: no quick add, no first-task button, nothing can be dragged or moved. */
  readOnly?: boolean;
  /** Runs before a move is sent; `null` cancels it. Default: no extras (server defaults apply). */
  dropInterceptor?: DropInterceptor;
  /** `items` is a filtered subset of a project that has tasks: an empty result is "no match", not "no task yet". */
  filtered?: boolean;
  /** Shown above the columns when a filter leaves nothing. */
  noMatches?: ReactNode;
  /** Shown under one column's quick add (a task created there that the filter hides). */
  createdNotice?: { statusId: string; node: ReactNode } | null;
  /** Per-card meta over the whole project (lib/subtasks useCardMeta). */
  meta?: ReadonlyMap<string, CardMeta>;
  /** Changes with the filter: every column goes back to its first page (the work a filter change does stays bounded). */
  filterKey?: string;
  /**
   * Every task of the project (the store, unfiltered): with it, Selesai/Dibatalkan columns that hold tasks offer
   * "Arsipkan semua di kolom ini…" (the api archives the whole status, whatever the filter shows). Absent: not offered
   * (a 1.1 api, an archived project).
   */
  archiveFrom?: Map<string, Item>;
}

const SCREEN_READER_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    "Untuk memindahkan task, tekan spasi. Lalu pakai tombol panah untuk memilih posisi atau kolom, spasi untuk menjatuhkan, atau Escape untuk membatalkan. Tekan Enter untuk membuka detail.",
};

// Pointer position first (mouse and touch), where a card under the pointer beats
// its column. The keyboard has no pointer, so it takes the nearest corner.
const CARD_SCROLLER = "[data-card-scroller]";

const collide: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return closestCorners(args);
  // A card scrolled out of its column's scroller is not under the pointer, even if its rect is.
  const visible = (id: string | number) => {
    const scroller = args.droppableContainers.find((d) => d.id === id)?.node.current?.closest(CARD_SCROLLER);
    const p = args.pointerCoordinates;
    if (!scroller || !p) return true;
    const r = scroller.getBoundingClientRect();
    return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
  };
  const cards = hits.filter((c) => !String(c.id).startsWith(COLUMN_DROP_PREFIX) && visible(c.id));
  if (cards.length) return cards;
  const columns = hits.filter((c) => String(c.id).startsWith(COLUMN_DROP_PREFIX));
  if (!columns.length) return closestCorners(args);
  // In the gap between two cards: the drop goes into that gap, not to the end (spec §5.8).
  const gap = gapUnderPointer(args, columns[0].id);
  return gap === null ? columns : [{ ...columns[0], data: { ...columns[0].data, gap } }, ...columns.slice(1)];
};

/** The pointer is over a column's cards but on none of them: the index of that gap (see gapIndex), else null. */
function gapUnderPointer(args: Parameters<CollisionDetection>[0], columnId: string | number): number | null {
  const p = args.pointerCoordinates;
  const col = args.droppableContainers.find((d) => d.id === columnId)?.node.current;
  if (!p || !col) return null;
  // Only inside the card list: the header and the quick add keep appending.
  const scroller = col.querySelector(CARD_SCROLLER)?.getBoundingClientRect();
  if (!scroller || p.x < scroller.left || p.x > scroller.right || p.y < scroller.top || p.y > scroller.bottom) return null;
  const rects: { top: number; height: number }[] = [];
  for (const d of args.droppableContainers) {
    if (d.id === args.active.id || String(d.id).startsWith(COLUMN_DROP_PREFIX)) continue;
    const node = d.node.current;
    const r = args.droppableRects.get(d.id);
    if (node && r && col.contains(node)) rects.push(r);
  }
  return gapIndex(rects, p.y);
}

const SWIPE_MIN_PX = 60;

// Module constants: useSensor memoises on its options object, and new sensors
// would give every card new drag listeners (defeating Card's memoisation).
const MOUSE_OPTIONS = { activationConstraint: { distance: 6 } };
const TOUCH_OPTIONS = { activationConstraint: { delay: 250, tolerance: 8 } };
const KEYBOARD_OPTIONS = {
  coordinateGetter: sortableKeyboardCoordinates,
  keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] },
};
const MEASURING = { droppable: { strategy: MeasuringStrategy.WhileDragging } };

export function Board({
  project,
  sync,
  statuses,
  items,
  members,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  resyncing = false,
  readOnly = false,
  dropInterceptor = defaultInterceptor,
  filtered = false,
  noMatches,
  createdNotice,
  meta,
  filterKey = "",
  archiveFrom,
}: BoardProps) {
  const now = useNow();
  const narrow = useMediaQuery("(max-width: 767px)");
  const ordered = useMemo(() => sortedStatuses(statuses), [statuses]);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const byStatus = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const it of items.values()) {
      const list = m.get(it.status_id);
      if (list) list.push(it);
      else m.set(it.status_id, [it]);
    }
    for (const list of m.values()) list.sort(compareItems);
    return m;
  }, [items]);

  // A column renders a page of cards (see visibleCards and useColumnPages): Done/Dibatalkan their latest 50,
  // open columns their first OPEN_COLUMN_PAGE; "Tampilkan N lainnya" (or scrolling an open column to its end)
  // adds a page. A filter change starts every column over at its first page.
  const pages = useColumnPages(filterKey);
  const categoryOf = useMemo(() => new Map(ordered.map((s) => [s.id, s.category])), [ordered]);
  pages.pinTemps(byStatus, (statusId) => categoryOf.get(statusId));
  const { showMore: addPage, limitOf, isPinned, pin } = pages;
  const showMore = useCallback((statusId: string) => addPage(statusId, categoryOf.get(statusId) ?? "done"), [addPage, categoryOf]);
  const shownByStatus = useMemo(() => {
    const m = new Map<string, { shown: Item[]; hidden: number }>();
    for (const s of ordered) m.set(s.id, visibleCards(byStatus.get(s.id) ?? [], s.category, limitOf(s.id, s.category), isPinned));
    return m;
  }, [ordered, byStatus, limitOf, isPinned]);

  // "Dibatalkan" starts collapsed.
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const toggleOpen = useCallback((statusId: string) => setOpen((o) => ({ ...o, [statusId]: !o[statusId] })), []);
  const inputs = useRef(new Map<string, HTMLInputElement>());
  // Stable (memoised columns stay put): each column reports its quick-add input.
  const setInput = useCallback((statusId: string, el: HTMLInputElement | null) => {
    if (el) inputs.current.set(statusId, el);
    else inputs.current.delete(statusId);
  }, []);
  const firstUnstarted = ordered.find((s) => s.category === "unstarted");
  useNewTaskHotkey(() => (firstUnstarted ? (inputs.current.get(firstUnstarted.id) ?? null) : null));

  const projectEmpty = items.size === 0 && !filtered;
  // On a phone only the picked column is mounted: show To Do first, then focus its input.
  const [pendingFocus, setPendingFocus] = useState(false);
  const addFirst = () => {
    if (!firstUnstarted) return;
    const input = inputs.current.get(firstUnstarted.id);
    if (input) input.focus();
    else {
      setPicked(firstUnstarted.id);
      setPendingFocus(true);
    }
  };
  const { move, pending, error, clearError } = useMoveItem(project, sync, dropInterceptor);

  // --- drag and drop ---------------------------------------------------------
  const sensors = useSensors(
    // A few pixels of travel before a drag starts, so a plain click still opens the card.
    useSensor(MouseSensor, MOUSE_OPTIONS),
    // Touch: press and hold 250 ms; scrolling and swiping stay free before that.
    useSensor(TouchSensor, TOUCH_OPTIONS),
    // Space lifts (Enter must keep opening the card), arrows move, Space drops, Escape cancels.
    useSensor(KeyboardSensor, KEYBOARD_OPTIONS),
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [target, setTarget] = useState<DropTarget | null>(null);
  const [ghostHeight, setGhostHeight] = useState(88);
  const dragging = useRef(false);

  // Drop maths run on the cards shown (a capped column's hidden cards are not targets).
  const columns = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const s of ordered) m.set(s.id, (shownByStatus.get(s.id)?.shown ?? []).filter((i) => !isTempItem(i)).map((i) => i.id));
    return m;
  }, [ordered, shownByStatus]);
  const statusOf = useCallback((id: string) => items.get(id)?.status_id, [items]);

  // The announcements get no collisions: they reuse the gap the last drag move saw over the same column.
  const lastGap = useRef<{ overId: string; gap: number | undefined } | null>(null);
  const targetFrom = useCallback(
    (e: Pick<DragMoveEvent, "active" | "over"> & { collisions?: DragMoveEvent["collisions"] }): DropTarget | null => {
      if (!e.over) return null;
      const overId = String(e.over.id);
      const a = e.active.rect.current.translated;
      const below = a ? a.top + a.height / 2 > e.over.rect.top + e.over.rect.height / 2 : false;
      let gap: number | undefined;
      if (e.collisions !== undefined) {
        const g = e.collisions?.find((c) => c.id === e.over?.id)?.data?.gap;
        gap = typeof g === "number" ? g : undefined;
        lastGap.current = { overId, gap };
      } else if (lastGap.current?.overId === overId) gap = lastGap.current.gap;
      return dropTarget({ activeId: String(e.active.id), overId, below, columns, statusOf, gap });
    },
    [columns, statusOf],
  );

  const focusCard = useCallback((id: string) => {
    // The card may re-mount in its new column; look once the move has rendered.
    setTimeout(() => document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"] a`)?.focus({ preventScroll: false }), 60);
  }, []);

  // "Pindahkan ke…" appends to the end of the column: the card stays rendered there (pinned, not the cards before it).
  const moveTo = useCallback(
    (item: Item, status: Status) => {
      if (item.status_id !== status.id) pin(item.id);
      void move(item.id, status.id, null);
    },
    [move, pin],
  );
  // Locked cards cannot be lifted (useSortable `disabled`): a reload in flight, or an archived project. The
  // sensors stay the same array (dnd-kit keys an effect on it, which must keep its length).
  const locked = resyncing || readOnly;
  const resyncingRef = useRef(resyncing);
  useEffect(() => {
    resyncingRef.current = resyncing;
  }, [resyncing]);

  const where = useCallback(
    (t: DropTarget | null) => {
      if (!t) return null;
      const st = ordered.find((s) => s.id === t.statusId);
      const total = (columns.get(t.statusId) ?? []).filter((id) => id !== activeId).length + 1;
      return st ? `kolom ${st.name}, posisi ${t.index + 1} dari ${total}` : null;
    },
    [activeId, columns, ordered],
  );
  const label = useCallback((id: string | number) => {
    const it = items.get(String(id));
    return it ? `${it.key} ${it.title}` : "task";
  }, [items]);

  const announcements: Announcements = useMemo(
    () => ({
      onDragStart: ({ active }) => `Mengangkat ${label(active.id)}.`,
      onDragOver: (e) => {
        const w = where(targetFrom(e));
        return w ? `${label(e.active.id)} di ${w}.` : undefined;
      },
      onDragEnd: (e) => {
        if (resyncingRef.current) return `Pemindahan ${label(e.active.id)} dibatalkan: papan sedang disinkronkan.`;
        const w = where(targetFrom(e));
        return w ? `${label(e.active.id)} dijatuhkan di ${w}.` : `${label(e.active.id)} dikembalikan ke tempat semula.`;
      },
      onDragCancel: ({ active }) => `Pemindahan ${label(active.id)} dibatalkan.`,
    }),
    [label, targetFrom, where],
  );

  function onDragStart(e: DragStartEvent) {
    dragging.current = true;
    lastGap.current = null;
    setGhostHeight(Math.round(e.active.rect.current.initial?.height ?? 88));
    setActiveId(String(e.active.id));
  }
  function onDragMove(e: DragMoveEvent) {
    const t = targetFrom(e);
    setTarget((cur) => (cur?.statusId === t?.statusId && cur?.index === t?.index ? cur : t));
  }
  function finish() {
    setActiveId(null);
    setTarget(null);
    setTimeout(() => (dragging.current = false), 0); // a touch drag ends with a touchend that must not swipe
  }
  function onDragEnd(e: DragEndEvent) {
    const t = targetFrom(e);
    const id = String(e.active.id);
    const from = items.get(id);
    finish();
    if (!t || !from) return;
    const here = columns.get(from.status_id)?.indexOf(id) ?? -1;
    if (t.statusId === from.status_id && t.index === here) {
      focusCard(id);
      return;
    }
    // A column with hidden cards: turn the index among the shown cards into one in the whole column. Done's
    // past-the-last-shown is the column end; an open column's is right after its last shown card (openColumnIndex),
    // and a card dropped there stays rendered (pinned).
    const without = (ids: string[]) => ids.filter((x) => x !== id);
    const whole = without((byStatus.get(t.statusId) ?? []).filter((i) => !isTempItem(i)).map((i) => i.id));
    let index: number | null = t.index;
    const target = ordered.find((s) => s.id === t.statusId);
    if ((shownByStatus.get(t.statusId)?.hidden ?? 0) > 0) {
      const shownWithout = without(columns.get(t.statusId) ?? []);
      if (target && !isCappedCategory(target.category)) {
        pin(id);
        index = openColumnIndex(shownWithout, whole, t.index);
      } else index = fullIndex(shownWithout, whole, t.index);
    }
    // While a filter hides cards, `whole` is the visible column: the key goes between the visible neighbours.
    void move(id, t.statusId, index, filtered ? whole : undefined).then(() => focusCard(id));
  }

  const activeItem = activeId ? items.get(activeId) : undefined;
  const activeCategory = activeItem ? ordered.find((s) => s.id === activeItem.status_id)?.category : undefined;

  // Columns beyond the edge: fade the side that has more.
  const row = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measureEdges = useCallback(() => {
    const el = row.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);
  // The observer reports each element once on observe and on every resize (a column growing or shrinking
  // with its cards), after layout. Reading the row's size from an effect instead forced a layout of the whole
  // board inside the commit, which made every filter change one long task.
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const ro = new ResizeObserver(measureEdges);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  }, [measureEdges, narrow, ordered]);

  // --- mobile: one column at a time -----------------------------------------
  const [picked, setPicked] = useState<string | null>(null);
  const current = ordered.find((s) => s.id === picked) ?? firstUnstarted ?? ordered[0];
  useEffect(() => {
    if (!pendingFocus || !firstUnstarted) return;
    const input = inputs.current.get(firstUnstarted.id);
    if (input) {
      input.focus();
      setPendingFocus(false);
    }
  }, [pendingFocus, firstUnstarted, current]);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    if (narrow && current) tabs.current.get(current.id)?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [narrow, current]);

  function step(by: number, focus = false) {
    const i = ordered.findIndex((s) => s.id === current?.id);
    const next = ordered[i + by];
    if (!next) return;
    setPicked(next.id);
    if (focus) tabs.current.get(next.id)?.focus();
  }

  // "Arsipkan semua di kolom ini…": tasks per status over the whole project (not the filtered view).
  const totals = useMemo(() => {
    const m = new Map<string, number>();
    if (archiveFrom) for (const it of archiveFrom.values()) m.set(it.status_id, (m.get(it.status_id) ?? 0) + 1);
    return m;
  }, [archiveFrom]);
  const [archivingColumn, setArchivingColumn] = useState<Status | null>(null);
  const archiveAll = useCallback((s: Status) => setArchivingColumn(s), []);
  const offerArchive = !!archiveFrom && !readOnly;

  const renderColumn = (s: Status, mobile: boolean) => {
    const collapsible = s.category === "cancelled" && !mobile;
    const view = shownByStatus.get(s.id);
    return (
      <Column
        key={s.id}
        status={s}
        items={view?.shown ?? NO_ITEMS}
        total={byStatus.get(s.id)?.length ?? 0}
        hidden={view?.hidden ?? 0}
        onShowMore={showMore}
        members={members}
        memberMap={memberMap}
        now={now}
        hrefFor={hrefFor}
        onOpen={onOpen}
        onQuickAdd={onQuickAdd}
        quickAddDisabled={quickAddDisabled}
        readOnly={readOnly}
        quickAddRef={setInput}
        collapsed={collapsible && !open[s.id]}
        onToggle={collapsible ? toggleOpen : undefined}
        statuses={ordered}
        onMoveTo={moveTo}
        locked={locked}
        pending={pending}
        activeId={activeId}
        dropIndex={target?.statusId === s.id ? target.index : null}
        ghostHeight={ghostHeight}
        fullWidth={mobile}
        notice={createdNotice?.statusId === s.id ? createdNotice.node : undefined}
        meta={meta}
        onArchiveAll={offerArchive && (totals.get(s.id) ?? 0) > 0 ? archiveAll : undefined}
      />
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {filtered && items.size === 0 && noMatches}
      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-control bg-danger-bg py-1 pl-3 pr-1 text-sm font-semibold text-danger">
          <span className="min-w-0 flex-1 py-2">{error}</span>
          <button
            type="button"
            aria-label="Tutup pesan"
            onClick={clearError}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control hover:bg-danger/10 md:size-9"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={collide}
        // Empty columns resize under a drag, so rects must be re-measured as it goes.
        measuring={MEASURING}
        accessibility={{ announcements, screenReaderInstructions: SCREEN_READER_INSTRUCTIONS }}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
        onDragCancel={finish}
      >
        {narrow && current ? (
          <div className="flex flex-col gap-2">
            <div
              role="tablist"
              aria-label="Kolom papan"
              className="relative -mx-1 flex gap-1 overflow-x-auto px-1 pb-1"
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  step(1, true);
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  step(-1, true);
                }
              }}
            >
              {ordered.map((s) => {
                const selected = s.id === current.id;
                const count = (byStatus.get(s.id) ?? []).length;
                return (
                  <button
                    key={s.id}
                    ref={(el) => {
                      if (el) tabs.current.set(s.id, el);
                      else tabs.current.delete(s.id);
                    }}
                    type="button"
                    role="tab"
                    id={`tab-${s.id}`}
                    aria-selected={selected}
                    aria-controls="board-panel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setPicked(s.id)}
                    className={cn(
                      "flex min-h-11 shrink-0 items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-colors duration-150 ease-out",
                      selected ? "border-accent bg-surface text-accent-text shadow-card" : "border-border bg-surface text-muted hover:text-text",
                    )}
                  >
                    <span aria-hidden>{categoryEmoji(s.category)}</span>
                    <span className="whitespace-nowrap">{s.name}</span>
                    <span role="img" aria-label={`${count} task`} className="rounded-chip bg-bg px-2 text-xs leading-5">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
            <div
              role="tabpanel"
              id="board-panel"
              aria-labelledby={`tab-${current.id}`}
              onTouchStart={(e) => {
                const t = e.touches[0];
                swipe.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
              }}
              onTouchEnd={(e) => {
                const from = swipe.current;
                swipe.current = null;
                if (!from || dragging.current) return;
                const t = e.changedTouches[0];
                const dx = t.clientX - from.x;
                if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > 1.5 * Math.abs(t.clientY - from.y)) step(dx < 0 ? 1 : -1);
              }}
              onTouchCancel={() => (swipe.current = null)}
            >
              {renderColumn(current, true)}
            </div>
          </div>
        ) : (
          <div
            // An empty project: the row keeps to its columns, so the card below sits right under them.
            className={cn("relative flex flex-col", projectEmpty ? "shrink-0" : "min-h-0 flex-1")}
          >
            <div ref={row} onScroll={measureEdges} className="relative flex min-h-0 flex-1 items-start gap-3 overflow-x-auto overscroll-x-contain pb-4">
              {ordered.map((s) => renderColumn(s, false))}
            </div>
            {edges.left && <div aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-bg to-transparent" />}
            {edges.right && <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-bg to-transparent" />}
          </div>
        )}
        {offerArchive && (
          <ArchiveColumnDialog
            projectId={project.id}
            status={archivingColumn}
            count={archivingColumn ? (totals.get(archivingColumn.id) ?? 0) : 0}
            onClose={() => setArchivingColumn(null)}
          />
        )}
        <DragOverlay dropAnimation={null}>
          {activeItem && activeCategory ? <CardPreview item={activeItem} category={activeCategory} members={memberMap} now={now} meta={meta?.get(activeItem.id)} /> : null}
        </DragOverlay>
      </DndContext>
      {/* Below the columns, so the board stands where it always does, with tasks or without. */}
      {projectEmpty && <EmptyProject onAdd={addFirst} readOnly={readOnly} />}
    </div>
  );
}
