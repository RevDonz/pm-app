"use client";

import { GanttChartSquare, Info } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EmptyProject } from "@/components/board/EmptyProject";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import { useItemPatcher } from "@/components/item/useItemPatch";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { sortedStatuses } from "@/lib/board";
import { CATEGORY_TOKEN, isHatchedCategory, isMutedCategory, MUTED_CATEGORY_OPACITY } from "@/lib/categoryColor";
import { barSpan, blockInfo, canEditGantt, datesOf, ganttRange, ganttRows, MAX_ARROWS, rangeText, sameDates, workdaysAfter, type GanttZoom } from "@/lib/gantt";
import { showSnackbar, type SnackbarAction } from "@/lib/snackbar";
import { CATEGORY_LABEL, CATEGORY_ORDER } from "@/lib/statuses";
import type { CardMeta } from "@/lib/subtasks";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Relation, Status, StatusCategory } from "@/lib/types";
import { useLayoutReady } from "@/lib/useLayoutReady";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useTodayWIB } from "@/lib/useNow";
import { useSameMap } from "@/lib/useSameMap";
import { todayWIB } from "@/lib/wib";
import { GanttTimeline, type GanttTimelineHandle } from "./GanttTimeline";
import { GANTT_STOP } from "./useSchedule";
import { ScaleControl } from "./ScaleControl";
import { UnscheduledSection } from "./UnscheduledSection";

export const GANTT_VIEW_ONLY = "Di layar ini Gantt hanya untuk melihat. Ubah tanggal lewat panel task.";
export const GANTT_VIEW_ONLY_TOUCH = "Di layar sentuh, Gantt hanya untuk melihat. Ubah tanggal lewat panel task.";
export const ARROWS_TRUNCATED = "Sebagian panah tidak ditampilkan. Persempit filter.";
export const GANTT_EMPTY = 'Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat, atau pakai "Jadwalkan" di bawah.';
/** Where "Jadwalkan" is not offered: phones and touch. */
export const GANTT_EMPTY_VIEW_ONLY = "Belum ada task yang punya tanggal. Isi tanggal mulai dan tenggat di panel task.";

export interface GanttViewProps {
  project: Project;
  sync: ProjectSync;
  statuses: Status[];
  /** The tasks the filter lets through. */
  items: Map<string, Item>;
  /** Every task of the project: a blocker the filter hides still blocks. */
  allItems: Map<string, Item>;
  relations: Map<string, Relation>;
  members: Member[];
  meta?: ReadonlyMap<string, CardMeta>;
  /** `gz=` in the URL. */
  zoom: GanttZoom;
  onZoomChange: (zoom: GanttZoom) => void;
  hrefFor: (item: Item) => string;
  onOpen?: (item: Item) => void;
  onQuickAdd: (text: string, statusId: string | null) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** An archived project: no quick add. */
  readOnly?: boolean;
  filtered?: boolean;
  noMatches?: ReactNode;
  createdNotice?: ReactNode;
}

/**
 * Gantt (spec §5.4): the tasks with dates on a timeline, sorted by start, with their "memblokir" arrows and
 * Bentrok marks; the undated ones folded under it. Clicking a bar opens the task; on a wide screen with a
 * mouse the dates and dependencies are changed here too (G9).
 */
export function GanttView({
  project,
  sync,
  statuses,
  items,
  allItems: freshItems,
  relations: freshRelations,
  members,
  meta,
  zoom,
  onZoomChange,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  readOnly = false,
  filtered = false,
  noMatches,
  createdNotice,
}: GanttViewProps) {
  const narrow = useMediaQuery("(max-width: 767px)");
  // G9: dates are changed here only on a wide screen with a mouse.
  const wide = useMediaQuery("(min-width: 1024px)");
  const mouse = useMediaQuery("(pointer: fine)");
  const editable = canEditGantt({ width: wide ? 1024 : 0, finePointer: mouse, archived: readOnly });
  const today = useTodayWIB();
  const timeline = useRef<GanttTimelineHandle>(null);
  const input = useRef<HTMLInputElement | null>(null);
  useNewTaskHotkey(() => input.current);
  const target = useMemo(() => sortedStatuses(statuses).find((s) => s.category === "unstarted") ?? null, [statuses]);

  // New Maps with every event of the project: kept while their entries are the same.
  const allItems = useSameMap(freshItems);
  const relations = useSameMap(freshRelations);
  const statusOf = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses]);
  const memberOf = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const { rows, unscheduled } = useMemo(() => ganttRows([...items.values()], (id) => meta?.get(id)?.parentKey ?? undefined), [items, meta]);
  const base = useMemo(() => ganttRange([...items.values()], today), [items, today]);
  const blocks = useMemo(() => blockInfo(relations.values(), allItems, (id) => statusOf.get(id)?.category), [relations, allItems, statusOf]);
  const conflictPairs = useSameMap(blocks.pairs);
  const kinds = useMemo(() => new Set(rows.map((r) => barSpan(r.item)?.kind)), [rows]);
  useLayoutReady("gantt", rows.length > 0);
  const [truncated, setTruncated] = useState(false);
  const categories = useMemo(() => {
    const used = new Set(rows.map((r) => statusOf.get(r.item.status_id)?.category));
    return CATEGORY_ORDER.filter((c) => used.has(c));
  }, [rows, statusOf]);

  // Folded, except when there is nothing else to see; then it stays open until the user folds it.
  const [open, setOpen] = useState<boolean | null>(null);
  if (open === null && rows.length === 0 && unscheduled.length > 0) setOpen(true);

  const patch = useItemPatcher(sync);
  /** The last undated task was scheduled from the keyboard: there is no list left to keep the focus in. */
  const toBar = useRef<string | null>(null);
  const schedule = useCallback(
    async ({ id, key }: Item) => {
      const start_date = todayWIB();
      const dates = { start_date, due_date: workdaysAfter(start_date, 4) };
      const none = { start_date: null, due_date: null };
      const tell = (text: string, action?: SnackbarAction) => showSnackbar({ text, action, focusFallback: GANTT_STOP });
      const saving = patch(id, { field: "due_date", body: dates, optimistic: dates });
      timeline.current?.reveal(id);
      toBar.current = id;
      const out = await saving;
      if (!out.ok) return tell(out.message);
      const undo = async () => {
        const now = sync.getState().items.get(id);
        if (!now || !sameDates(datesOf(now), dates)) return tell(`Tanggal ${key} sudah diubah lagi, jadi tidak diurungkan.`);
        const undone = await patch(id, { field: "due_date", body: none, optimistic: none });
        if (!undone.ok) tell(undone.message);
      };
      tell(`${key} dijadwalkan ${rangeText(dates.start_date, dates.due_date)}.`, { label: "Urungkan", run: () => void undo() });
    },
    [patch, sync],
  );
  useLayoutEffect(() => {
    const id = toBar.current;
    if (id === null) return;
    toBar.current = null;
    if (unscheduled.length === 0 && document.activeElement === document.body) timeline.current?.focus(id);
  }, [unscheduled]);

  return (
    <div data-quick-add-host="" className="flex flex-col gap-3 md:min-h-0 md:flex-1">
      {createdNotice}
      {!editable && !readOnly && rows.length > 0 && (
        <p className="flex items-center gap-2 rounded-control bg-accent/10 px-3 py-2 text-sm text-text">
          <Info aria-hidden className="size-4 shrink-0 text-accent-text" />
          {wide ? GANTT_VIEW_ONLY_TOUCH : GANTT_VIEW_ONLY}
        </p>
      )}
      <div className={cn("flex min-h-0 flex-col", rows.length > 0 && "rounded-card border border-border bg-surface")}>
        {(!readOnly || rows.length > 0) && (
          // Above the scroll box, so the quick add's suggestions are not cut off by it.
          <div className={cn("relative z-10 flex shrink-0 flex-wrap items-start justify-between gap-x-4 gap-y-2", rows.length > 0 ? "border-b border-border p-2" : "pb-3")}>
            {!readOnly && (
              <QuickAdd
                label="Tambah task"
                placeholder="Tambah task… (Enter)"
                members={members}
                disabled={quickAddDisabled}
                inputRef={input}
                onSubmit={(text) => onQuickAdd(text, target?.id ?? null)}
                className="w-full min-w-0 md:w-auto md:max-w-xl md:flex-1"
              />
            )}
            {rows.length > 0 && (
              <div className="ml-auto flex items-center gap-2 max-md:w-full max-md:justify-between">
                <Button variant="secondary" onClick={() => timeline.current?.showToday()}>
                  Hari ini
                </Button>
                <ScaleControl zoom={zoom} onChange={onZoomChange} phone={narrow} />
              </div>
            )}
          </div>
        )}
        {rows.length > 0 ? (
          <GanttTimeline
            ref={timeline}
            project={project}
            sync={sync}
            patch={patch}
            editable={editable}
            rows={rows}
            base={base}
            zoom={zoom}
            today={today}
            narrow={narrow}
            statuses={statusOf}
            members={memberOf}
            relations={relations}
            blockedBy={blocks.blockedBy}
            conflictWith={blocks.conflictWith}
            conflictPairs={conflictPairs}
            hrefFor={hrefFor}
            onOpen={onOpen}
            onTruncated={setTruncated}
          />
        ) : items.size > 0 ? (
          <EmptyState role="status" icon={GanttChartSquare} text={readOnly ? "Belum ada task yang punya tanggal." : editable ? GANTT_EMPTY : GANTT_EMPTY_VIEW_ONLY} />
        ) : filtered ? (
          noMatches
        ) : (
          <EmptyProject onAdd={() => input.current?.focus()} readOnly={readOnly} />
        )}
      </div>
      {rows.length > 0 && (
        <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 px-1 text-xs text-muted">
          <Legend categories={categories} milestones={kinds.has("milestone")} starts={kinds.has("start-only")} />
          {/* Keeps its room whenever it may be needed: a line that came and went would resize the list, and with it the number of arrows. */}
          {relations.size > MAX_ARROWS && (
            <span aria-hidden data-gantt-truncated={truncated} className={cn("ml-auto font-semibold text-text", !truncated && "invisible")}>
              {ARROWS_TRUNCATED}
            </span>
          )}
        </div>
      )}
      <p role="status" className="sr-only">
        {rows.length > 0 && truncated ? ARROWS_TRUNCATED : ""}
      </p>
      <UnscheduledSection items={unscheduled} open={open ?? false} onToggle={() => setOpen(!open)} members={memberOf} hrefFor={hrefFor} onOpen={onOpen} onSchedule={editable ? schedule : undefined} />
    </div>
  );
}

/** What the bars' colours and shapes mean, for those on the timeline. */
function Legend({ categories, milestones, starts }: { categories: StatusCategory[]; milestones: boolean; starts: boolean }) {
  return (
    <ul aria-label="Warna dan bentuk bar" className="flex flex-wrap gap-x-4 gap-y-1">
      {categories.map((c) => (
        <li key={c} className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            style={{ backgroundColor: isHatchedCategory(c) ? undefined : CATEGORY_TOKEN[c], opacity: isMutedCategory(c) ? MUTED_CATEGORY_OPACITY : undefined }}
            className={cn("h-2.5 w-4 rounded-[3px]", isHatchedCategory(c) && "cat-hatch")}
          />
          {CATEGORY_LABEL[c]}
        </li>
      ))}
      {milestones && (
        <li className="inline-flex items-center gap-1.5">
          <span aria-hidden className="mx-0.5 size-2.5 rotate-45 rounded-[1px] bg-muted" />
          Hanya tenggat
        </li>
      )}
      {starts && (
        <li className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-2.5 w-4 rounded-l-[3px] bg-linear-to-r from-muted from-25% to-transparent" />
          Hanya mulai
        </li>
      )}
    </ul>
  );
}
