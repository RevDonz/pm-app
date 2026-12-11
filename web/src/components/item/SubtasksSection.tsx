"use client";

import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRef } from "react";
import { categoryEmoji } from "@/lib/board";
import { subtaskChipText, subtaskProgress, type CategoryOf } from "@/lib/subtasks";
import type { Cycle, Item, Member, Status } from "@/lib/types";
import { AssigneeAvatars } from "@/components/board/Card";
import { QuickAdd } from "@/components/board/QuickAdd";
import { isTempItem } from "@/components/board/useCreateItem";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { PanelSection } from "./PanelSection";

// Phones: the title takes the first line, status · key · cycle · assignees the second.
const title = "min-w-0 break-words text-sm font-semibold max-md:order-first max-md:basis-full md:flex-1";

export interface SubtasksSectionProps {
  /** The board children of the open task, oldest first (lib/subtasks childrenOf). */
  subtasks: Item[];
  statuses: Status[];
  members: Member[];
  memberMap: Map<string, Member>;
  cycles: Map<string, Cycle>;
  open: boolean;
  onToggle: () => void;
  /** The empty row was clicked: show the quick add (the section counts as open). */
  adding: boolean;
  onAdd: () => void;
  /** Resolves to an error message under the input, or null. */
  onCreate: (text: string) => Promise<string | null>;
  hrefFor?: (it: Item) => string;
  onOpen?: (it: Item) => void;
  /** A resync is running: no quick add for now. */
  disabled: boolean;
  /** An archived project: no quick add at all. */
  readOnly: boolean;
}

/**
 * "Sub-task" (only on a task that is not a sub-task itself): the children with
 * status, assignees and their own cycle, the progress "2/5 selesai", and a
 * quick add "Tambah sub-task… (Enter)" that posts parent_id.
 */
export function SubtasksSection({
  subtasks,
  statuses,
  members,
  memberMap,
  cycles,
  open,
  onToggle,
  adding,
  onAdd,
  onCreate,
  hrefFor,
  onOpen,
  disabled,
  readOnly,
}: SubtasksSectionProps) {
  const input = useRef<HTMLInputElement | null>(null);
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const categoryOf: CategoryOf = (id) => byId.get(id)?.category;
  const progress = subtaskProgress(subtasks, categoryOf);
  const empty = subtasks.length === 0;

  if (empty && !adding) {
    if (readOnly) return null;
    return (
      <PanelSection
        title="Sub-task"
        open={false}
        onToggle={onToggle}
        emptyAction={{
          label: "Tambah sub-task",
          disabled,
          onClick: () => {
            onAdd();
            // The input mounts with this render; focus it right after.
            requestAnimationFrame(() => input.current?.focus());
          },
        }}
      />
    );
  }

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <PanelSection title="Sub-task" count={empty ? null : subtaskChipText(progress)} open={open || (empty && adding)} onToggle={onToggle}>
      {!empty && (
        <>
          <div className="flex items-center gap-3">
            <div aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-bg ring-1 ring-inset ring-border">
              <div className="h-full rounded-full bg-success transition-[width] duration-300 ease-out motion-reduce:transition-none" style={{ width: `${pct}%` }} />
            </div>
            <span data-subtask-progress className="shrink-0 text-sm font-semibold text-muted tabular-nums">
              {progress.label}
            </span>
          </div>
          <ul aria-label="Daftar sub-task" className="flex flex-col divide-y divide-border rounded-control border border-border">
            {subtasks.map((c) => {
              const st = byId.get(c.status_id);
              const cycle = c.cycle_id ? cycles.get(c.cycle_id) : undefined;
              const temp = isTempItem(c);
              const finished = st?.category === "done" || st?.category === "cancelled";
              return (
                <li
                  key={c.id}
                  data-subtask-row={c.id}
                  aria-busy={temp || undefined}
                  className={cn("flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 md:min-h-10 md:flex-nowrap md:py-1.5", temp && "opacity-70")}
                >
                  <span className="shrink-0 md:w-28">
                    {st && (
                      <Chip>
                        <span aria-hidden>{categoryEmoji(st.category)}</span>
                        {st.name}
                      </Chip>
                    )}
                  </span>
                  <span className="shrink-0 text-xs font-semibold text-muted">{temp ? "" : c.key}</span>
                  {temp ? (
                    <span className={cn(title, "text-text")}>{c.title}</span>
                  ) : (
                    <Link
                      href={hrefFor ? hrefFor(c) : `?item=${encodeURIComponent(c.key)}`}
                      scroll={false}
                      onNavigate={
                        onOpen &&
                        ((e) => {
                          e.preventDefault();
                          onOpen(c);
                        })
                      }
                      className={cn(title, "hover:underline", finished ? "text-muted line-through decoration-muted/60" : "text-text")}
                    >
                      {c.title}
                    </Link>
                  )}
                  {cycle && (
                    <Chip role="img" aria-label={`Siklus ${cycle.name}`} className="shrink-0">
                      <RefreshCw aria-hidden className="size-3" />
                      {cycle.name}
                    </Chip>
                  )}
                  <span className="ml-auto flex min-w-11 shrink-0 justify-end">
                    <AssigneeAvatars ids={c.assignee_ids} members={memberMap} />
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {!readOnly && (
        <QuickAdd label="Tambah sub-task" placeholder="Tambah sub-task… (Enter)" members={members} disabled={disabled} inputRef={input} onSubmit={onCreate} />
      )}
    </PanelSection>
  );
}
