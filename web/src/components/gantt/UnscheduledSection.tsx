"use client";

import { ChevronRight } from "lucide-react";
import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { AssigneeAvatars } from "@/components/board/Card";
import { isTempItem } from "@/components/board/useCreateItem";
import { cn } from "@/components/ui/cn";
import type { Item, Member } from "@/lib/types";
import { TaskLink } from "./TaskLink";

/** Rows shown at first and per "Tampilkan lebih banyak": a project new to Gantt has no dates at all. */
const PAGE = 50;

/** "Belum dijadwalkan (8)" (spec §5.4): the tasks without any date, folded under the timeline. */
export function UnscheduledSection({ items, open, onToggle, members, hrefFor, onOpen, onSchedule }: {
  items: Item[];
  open: boolean;
  onToggle: () => void;
  members: Map<string, Member>;
  hrefFor: (item: Item) => string;
  onOpen?: (item: Item) => void;
  /** "Jadwalkan" on each row; absent where dates cannot be changed. */
  onSchedule?: (item: Item) => void;
}) {
  const section = useRef<HTMLElement>(null);
  /** The row whose "Jadwalkan" was pressed: once it has left the list, the focus goes to the row now in its place. */
  const left = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = left.current;
    left.current = null;
    if (at === null || document.activeElement !== document.body) return;
    const buttons = section.current?.querySelectorAll<HTMLElement>("[data-gantt-schedule]") ?? [];
    buttons[Math.min(at, buttons.length - 1)]?.focus();
  }, [items]);
  const schedule = useCallback(
    (item: Item, index: number) => {
      left.current = index;
      onSchedule?.(item);
    },
    [onSchedule],
  );
  const [limit, setLimit] = useState(PAGE);
  const id = useId();
  if (items.length === 0) return null;
  return (
    <section ref={section} data-gantt-unscheduled="" className={cn("flex flex-col rounded-card border border-border bg-surface", open && "md:max-h-[40%] md:min-h-32 md:shrink-0")}>
      <h2 className="shrink-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={onToggle}
          className="flex min-h-11 w-full items-center gap-2 rounded-card px-3 text-left text-sm font-semibold text-text hover:bg-bg md:min-h-10"
        >
          <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-muted transition-transform motion-reduce:transition-none", open && "rotate-90")} />
          Belum dijadwalkan ({items.length})
        </button>
      </h2>
      {open && (
        <div id={id} className="min-h-0 overflow-y-auto rounded-b-card border-t border-border">
          <ul>
            {items.slice(0, limit).map((it, i) => (
              <UnscheduledRow key={it.id} item={it} members={members} href={hrefFor(it)} onOpen={onOpen} index={i} onSchedule={onSchedule && schedule} />
            ))}
          </ul>
          {items.length > limit && (
            <div className="flex flex-wrap items-center gap-3 p-3">
              <button
                type="button"
                onClick={() => setLimit((n) => n + PAGE)}
                className="min-h-11 rounded-control border border-border bg-surface px-4 text-sm font-semibold hover:bg-bg md:min-h-9"
              >
                Tampilkan lebih banyak
              </button>
              <span className="text-sm text-muted">
                {limit} dari {items.length} task ditampilkan
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const UnscheduledRow = memo(function UnscheduledRow({ item, members, href, onOpen, index, onSchedule }: { item: Item; members: Map<string, Member>; href: string; onOpen?: (item: Item) => void; index: number; onSchedule?: (item: Item, index: number) => void }) {
  return (
    <li data-item-id={item.id} className="border-b border-border last:border-b-0">
      <div data-gantt-cell="" className="flex min-h-11 items-center gap-3 px-3 hover:bg-bg md:min-h-10">
        <TaskLink item={item} href={href} onOpen={onOpen} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 hover:underline md:min-h-10">
          <span className="shrink-0 text-xs font-semibold text-accent-text">{item.key}</span>
          <span className="truncate text-sm text-text">{item.title}</span>
        </TaskLink>
        <AssigneeAvatars ids={item.assignee_ids} members={members} />
        {onSchedule && !isTempItem(item) && (
          <button
            type="button"
            data-gantt-schedule=""
            aria-label={`Jadwalkan ${item.key} ${item.title}`}
            // The second click of a double click would land on the next row, which has moved up.
            onClick={(e) => e.detail < 2 && onSchedule(item, index)}
            className="min-h-8 shrink-0 rounded-control border border-border bg-surface px-3 text-sm font-semibold text-text hover:bg-bg"
          >
            Jadwalkan
          </button>
        )}
      </div>
    </li>
  );
});
