"use client";

import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { EmptyProject } from "@/components/board/EmptyProject";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import type { CreateExtra } from "@/components/board/useCreateItem";
import { sortedStatuses } from "@/lib/board";
import { monthOf } from "@/lib/calendar";
import type { Item, Member, Project, Status, StatusCategory } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useSameMap } from "@/lib/useSameMap";
import { AgendaView, NO_MATCH_THIS_MONTH } from "./AgendaView";
import { MonthGrid } from "./MonthGrid";
import type { MonthChange } from "./MonthNav";

export interface CalendarViewProps {
  project: Project;
  statuses: Status[];
  /** The filtered tasks; `sort=` does not apply here (spec §5.1). */
  items: Map<string, Item>;
  members: Member[];
  /** `cal=`, or this month (lib/calendar calMonthOf). */
  month: string;
  /** Today's WIB date. */
  today: string;
  onMonthChange: MonthChange;
  hrefFor: (it: Item) => string;
  onOpen: (it: Item) => void;
  onQuickAdd: (text: string, statusId: string | null, extra?: CreateExtra) => Promise<string | null>;
  quickAddDisabled: boolean;
  /** An archived project: no quick add, no "+". */
  readOnly?: boolean;
  /** `items` is a filtered subset of a project that has tasks. */
  filtered?: boolean;
  noMatches?: ReactNode;
  createdNotice?: ReactNode;
}

/** Kalender (spec §5.3): tasks on their due date, a month grid from 768 px up and an agenda on phones. */
export function CalendarView({
  statuses,
  items,
  members,
  month,
  today,
  onMonthChange,
  hrefFor,
  onOpen,
  onQuickAdd,
  quickAddDisabled,
  readOnly = false,
  filtered = false,
  noMatches,
  createdNotice,
}: CalendarViewProps) {
  const narrow = useMediaQuery("(max-width: 767px)");
  const target = useMemo(() => sortedStatuses(statuses).find((s) => s.category === "unstarted") ?? null, [statuses]);
  // Kept while no status changes its category: the days are memoised on it.
  const categories = useSameMap(useMemo(() => new Map(statuses.map((s) => [s.id, s.category])), [statuses]));
  const categoryOf = useCallback((it: Item): StatusCategory => categories.get(it.status_id) ?? "backlog", [categories]);
  const input = useRef<HTMLInputElement | null>(null);
  useNewTaskHotkey(() => input.current);

  const monthHasTask = useMemo(() => [...items.values()].some((it) => it.due_date && monthOf(it.due_date) === month), [items, month]);
  const nothing = items.size > 0 ? null : filtered ? noMatches : <EmptyProject onAdd={() => input.current?.focus()} readOnly={readOnly} />;
  const shared = { month, today, onMonthChange, items, categoryOf, hrefFor, onOpen };

  return (
    <div data-quick-add-host="" className="flex flex-col gap-3">
      {!readOnly && (
        <div className="flex gap-x-3 gap-y-1 max-md:flex-col">
          <QuickAdd
            label="Tambah task"
            placeholder="Tambah task… (Enter)"
            members={members}
            disabled={quickAddDisabled}
            inputRef={input}
            onSubmit={(text) => onQuickAdd(text, target?.id ?? null)}
            className="min-w-0 max-w-xl md:flex-1"
          />
          {target && (
            // Such a task is not in the grid: say so, and where one with a due date comes from.
            <p className="min-w-0 text-xs text-muted md:max-w-[60%] md:shrink-0 md:truncate md:py-2.5">
              Masuk ke {target.name} tanpa tenggat.<span className="max-xl:hidden"> Pakai + di tanggal untuk langsung mengisi tenggat.</span>
            </p>
          )}
        </div>
      )}
      {createdNotice}
      {narrow ? (
        <AgendaView {...shared} filtered={filtered} notice={nothing ?? undefined} />
      ) : (
        <MonthGrid
          {...shared}
          members={members}
          onAdd={(text, due_date) => onQuickAdd(text, target?.id ?? null, { due_date })}
          addDisabled={quickAddDisabled}
          targetName={target?.name}
          readOnly={readOnly}
          notice={
            nothing ??
            (!monthHasTask ? (
              <p role="status" className="rounded-control border border-border bg-surface px-3 py-2 text-sm text-muted">
                {filtered ? NO_MATCH_THIS_MONTH : "Tidak ada task bertenggat di bulan ini."}
              </p>
            ) : null)
          }
        />
      )}
    </div>
  );
}
