"use client";

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { EmptyProject } from "@/components/board/EmptyProject";
import { QuickAdd, useNewTaskHotkey } from "@/components/board/QuickAdd";
import type { CreateExtra } from "@/components/board/useCreateItem";
import { cn } from "@/components/ui/cn";
import { sortedStatuses } from "@/lib/board";
import { monthOf } from "@/lib/calendar";
import { parseQuickAdd } from "@/lib/quickadd";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Member, Project, Status, StatusCategory } from "@/lib/types";
import { useLayoutReady } from "@/lib/useLayoutReady";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useSameMap } from "@/lib/useSameMap";
import { AgendaView, NO_MATCH_THIS_MONTH } from "./AgendaView";
import { MonthGrid } from "./MonthGrid";
import type { MonthChange } from "./MonthNav";

export interface CalendarViewProps {
  project: Project;
  sync: ProjectSync;
  /** A reload is running: nothing can be moved. */
  resyncing?: boolean;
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
  sync,
  resyncing = false,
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
  useLayoutReady("calendar", items.size > 0);

  // The tray "Tanpa tenggat": always beside the grid where there is room, else opened from the month header.
  const trayFixed = useMediaQuery("(min-width: 1280px)");
  const [trayOpen, setTrayOpen] = useState(false);
  /** The last task the quick add above made: without a due date it is not in the grid, so say where it went. */
  const [created, setCreated] = useState<string | null>(null);
  async function quickAdd(text: string) {
    setCreated(null);
    const error = await onQuickAdd(text, target?.id ?? null);
    if (!error) setCreated(parseQuickAdd(text, { members }).title);
    return error;
  }
  const whereTo = created !== null && !createdNotice && !trayFixed && !trayOpen;

  const monthHasTask = useMemo(() => [...items.values()].some((it) => it.due_date && monthOf(it.due_date) === month), [items, month]);
  const nothing = items.size === 0 && filtered ? noMatches : null;
  const empty = items.size === 0 && !filtered ? <EmptyProject onAdd={() => input.current?.focus()} readOnly={readOnly} /> : null;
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
            onSubmit={quickAdd}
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
      {!readOnly && (
        <div className={cn("flex min-w-0 items-center gap-1 text-sm", !whereTo && "sr-only")}>
          {/* Always there, so it is read out when its text appears. */}
          <p role="status" className="min-w-0 truncate">
            {whereTo && (
              <>
                <span className="font-semibold">{created}</span> masuk ke Tanpa tenggat.
              </>
            )}
          </p>
          {whereTo && !narrow && (
            <button
              type="button"
              onClick={() => {
                setCreated(null);
                setTrayOpen(true);
                document.querySelector<HTMLElement>("[data-tray-button]")?.focus();
              }}
              className="min-h-8 shrink-0 rounded-control px-2 font-semibold text-accent-text hover:bg-accent/10"
            >
              Lihat
            </button>
          )}
        </div>
      )}
      {narrow ? (
        <AgendaView {...shared} filtered={filtered} notice={nothing ?? empty ?? undefined} />
      ) : (
        <MonthGrid
          {...shared}
          members={members}
          onAdd={(text, due_date) => onQuickAdd(text, target?.id ?? null, { due_date })}
          addDisabled={quickAddDisabled}
          targetName={target?.name}
          sync={sync}
          resyncing={resyncing}
          filtered={filtered}
          trayFixed={trayFixed}
          trayOpen={trayOpen}
          onTrayOpen={(open) => {
            setCreated(null);
            setTrayOpen(open);
          }}
          readOnly={readOnly}
          footer={empty}
          notice={
            nothing ??
            (!monthHasTask ? (
              <p role="status" className="rounded-control border border-border bg-surface px-3 py-2 text-sm text-muted">
                {/* The card for an empty project is below the grid, maybe off screen: say it here too. */}
                {filtered ? NO_MATCH_THIS_MONTH : empty ? "Belum ada task di proyek ini." : "Tidak ada task bertenggat di bulan ini."}
              </p>
            ) : null)
          }
        />
      )}
    </div>
  );
}
