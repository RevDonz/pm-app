"use client";

import { Pencil } from "lucide-react";
import Link from "next/link";
import { memo, type ReactNode } from "react";
import { AssigneeAvatars } from "@/components/board/Card";
import { AttachmentsChip, DueChip, ParentLine } from "@/components/board/MetaChips";
import { PriorityChip } from "@/components/board/PriorityChip";
import { isTempItem } from "@/components/board/useCreateItem";
import { ModuleChips } from "@/components/modules/ModuleChips";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { formatJakarta, relativeTime } from "@/lib/activity";
import { TYPE_LABEL } from "@/lib/board";
import { CATEGORY_TINT_CLASS, CATEGORY_TOKEN } from "@/lib/categoryColor";
import type { CardMeta } from "@/lib/subtasks";
import type { Cycle, Item, Label, Member, Module, Status } from "@/lib/types";
import { formatDayMonth, formatDayMonthYear } from "@/lib/wib";
import { SHEET_COLUMN, type SheetColumnId } from "./columns";

/** What the cells need to name the ids of a task; one stable object, so unchanged rows do not render again. */
export interface SheetLookup {
  statuses: ReadonlyMap<string, Status>;
  members: Map<string, Member>;
  labels: ReadonlyMap<string, Label>;
  cycles: ReadonlyMap<string, Cycle>;
  modules: ReadonlyMap<string, Module>;
}

/**
 * Kode is frozen at the left edge, Judul beside it from 768 px up. A frozen cell takes the row's own
 * background (bg-inherit): the other cells slide under it, and the last frozen edge casts a shadow while they do.
 */
export function frozenClass(id: SheetColumnId): string {
  if (id === "key") return "sticky left-0 z-[1] bg-inherit max-md:border-r max-md:[[data-scrolled-x]_&]:shadow-[6px_0_8px_-6px_var(--overlay)]";
  if (id === "title") return "bg-inherit md:sticky md:left-[var(--sheet-key)] md:z-[1] md:border-r md:[[data-scrolled-x]_&]:shadow-[6px_0_8px_-6px_var(--overlay)]";
  return "";
}

const Empty = () => (
  <span className="text-muted">
    <span aria-hidden>–</span>
    <span className="sr-only">Kosong</span>
  </span>
);

const MAX_LABELS = 2;

function LabelChips({ ids, labels }: { ids: readonly string[]; labels: ReadonlyMap<string, Label> }) {
  const list = ids
    .map((id) => labels.get(id))
    .filter((l): l is Label => !!l)
    .sort((a, b) => a.name.localeCompare(b.name, "id"));
  if (list.length === 0) return <Empty />;
  const rest = list.slice(MAX_LABELS).map((l) => l.name);
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      {list.slice(0, MAX_LABELS).map((l) => (
        <Chip key={l.id} title={l.name} className="min-w-0">
          <span aria-hidden className="size-2.5 shrink-0 rounded-full ring-1 ring-inset ring-black/10 [[data-theme=dark]_&]:ring-white/20" style={{ backgroundColor: l.color }} />
          <span className="truncate">{l.name}</span>
        </Chip>
      ))}
      {rest.length > 0 && (
        <Chip role="img" aria-label={`dan ${rest.length} label lain: ${rest.join(", ")}`} title={rest.join(", ")} className="shrink-0">
          +{rest.length}
        </Chip>
      )}
    </span>
  );
}

const When = ({ iso, now }: { iso: string; now: number }) => (
  <time dateTime={iso} title={formatJakarta(iso)} className="truncate">
    {relativeTime(iso, now)}
  </time>
);

function cellContent(id: Exclude<SheetColumnId, "key">, it: Item, meta: CardMeta | undefined, look: SheetLookup, now: number): ReactNode {
  switch (id) {
    case "title":
      return (
        <span title={it.title} className="truncate font-semibold">
          {it.title}
        </span>
      );
    case "status": {
      const st = look.statuses.get(it.status_id);
      if (!st) return <Empty />;
      return (
        <span title={st.name} className={cn("inline-flex min-w-0 items-center gap-1.5 rounded-chip px-2 py-0.5 text-xs font-semibold", CATEGORY_TINT_CLASS[st.category])}>
          <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: CATEGORY_TOKEN[st.category] }} />
          <span className="truncate">{st.name}</span>
        </span>
      );
    }
    case "priority":
      return it.priority === "none" ? <Empty /> : <PriorityChip priority={it.priority} all />;
    case "type":
      return <Chip tone={it.type === "bug" ? "bug" : it.type === "feature" ? "feature" : "neutral"}>{TYPE_LABEL[it.type]}</Chip>;
    case "assignees":
      return it.assignee_ids.some((a) => look.members.has(a)) ? <AssigneeAvatars ids={it.assignee_ids} members={look.members} /> : <Empty />;
    case "labels":
      return <LabelChips ids={it.label_ids} labels={look.labels} />;
    case "start":
      return it.start_date ? <span title={formatDayMonthYear(it.start_date)}>{formatDayMonth(it.start_date)}</span> : <Empty />;
    case "due":
      return it.due_date ? (
        <span title={formatDayMonthYear(it.due_date)}>
          <DueChip due={it.due_date} />
        </span>
      ) : (
        <Empty />
      );
    case "estimate":
      return it.estimate_points === null || it.estimate_points === undefined ? <Empty /> : <span className="tabular-nums">{it.estimate_points}</span>;
    case "cycle": {
      const name = it.cycle_id ? look.cycles.get(it.cycle_id)?.name : undefined;
      return name ? (
        <span title={name} className="truncate">
          {name}
        </span>
      ) : (
        <Empty />
      );
    }
    case "modules":
      return it.module_ids?.some((m) => look.modules.has(m)) ? <ModuleChips ids={it.module_ids} modules={look.modules} max={1} /> : <Empty />;
    case "parent":
      return meta?.parentKey ? <ParentLine parentKey={meta.parentKey} /> : <Empty />;
    case "attachments":
      return it.attachment_count ? <AttachmentsChip count={it.attachment_count} /> : <Empty />;
    case "created_at":
      return <When iso={it.created_at} now={now} />;
    case "updated_at":
      return <When iso={it.updated_at} now={now} />;
  }
}

export interface SheetRowProps {
  item: Item;
  /** Its place among the filtered, sorted tasks, from 0. */
  index: number;
  height: number;
  columns: readonly SheetColumnId[];
  /** The column holding the grid's tab stop, when it is in this row. */
  activeCol: SheetColumnId | null;
  meta: CardMeta | undefined;
  lookup: SheetLookup;
  href: string;
  onOpen?: (item: Item) => void;
  /** The clock of the relative dates; constant while none of them is shown. */
  now: number;
  /** How an editable cell is opened: from the keyboard or a click on the selected cell ("cell"), a tap on a button (phones), or not at all (an archived project). */
  editing: "cell" | "button" | "none";
}

/** This cell can be edited: shown on hover and focus, over the end of the text (the cell's own background hides it there). One element for every cell, so a row that renders again skips it. */
const EDIT_CUE = (
  <span aria-hidden className="pointer-events-none absolute inset-y-0.5 right-0.5 hidden items-center bg-inherit px-1 text-muted group-hover/cell:flex group-focus/cell:flex">
    <Pencil className="size-3" />
  </span>
);

const focusable = "flex size-full min-w-0 items-center px-2 md:px-3";

/**
 * One task. Each cell has one focusable element, marked data-sheet-cell: the cell itself, in Kode the link
 * to the task, on phones the button that opens the editor. It knows nothing of the open editor (CellEditor
 * sits outside the grid), so typing renders no row. The row's class never changes with its content: flashRemote adds its own on the element.
 */
export const SheetRow = memo(function SheetRow({ item, index, height, columns, activeCol, meta, lookup, href, onOpen, now, editing }: SheetRowProps) {
  const temp = isTempItem(item);
  return (
    <div
      role="row"
      aria-rowindex={index + 2}
      aria-busy={temp || undefined}
      data-sheet-row={item.id}
      data-item-id={item.id}
      style={{ top: index * height, height }}
      className="absolute inset-x-0 grid bg-surface text-sm [grid-template-columns:var(--sheet-columns)] hover:bg-bg aria-busy:opacity-70"
    >
      {columns.map((id) => {
        const tabIndex = activeCol === id ? 0 : -1;
        const box = cn("min-w-0 border-b border-border", frozenClass(id));
        if (id !== "key") {
          const editable = SHEET_COLUMN[id].editable && editing !== "none" && !temp;
          const inner = cn(focusable, "overflow-hidden whitespace-nowrap");
          if (editable && editing === "button")
            return (
              <div key={id} role="gridcell" className={box}>
                <button type="button" aria-haspopup="dialog" data-sheet-cell={id} tabIndex={tabIndex} className={cn(inner, "text-left")}>
                  {cellContent(id, item, meta, lookup, now)}
                </button>
              </div>
            );
          return (
            <div
              key={id}
              role="gridcell"
              aria-readonly={!editable || undefined}
              data-sheet-cell={id}
              tabIndex={tabIndex}
              className={cn(
                box,
                inner,
                // Judul is positioned already (frozen).
                editable && cn("group/cell cursor-default hover:ring-1 hover:ring-inset hover:ring-border-strong/60", id !== "title" && "relative bg-inherit"),
              )}
            >
              {cellContent(id, item, meta, lookup, now)}
              {editable && EDIT_CUE}
            </div>
          );
        }
        // A long code wraps ("PRODUKSI-" / "1204") rather than losing its number.
        const code = cn(focusable, "text-xs font-semibold leading-4 [overflow-wrap:anywhere]");
        return temp ? (
          <div key={id} role="gridcell" aria-readonly data-sheet-cell={id} tabIndex={tabIndex} className={cn(box, code, "text-muted")}>
            {item.key}
          </div>
        ) : (
          <div key={id} role="gridcell" aria-readonly className={box}>
            <Link
              href={href}
              scroll={false}
              prefetch={false}
              onNavigate={
                onOpen &&
                ((e) => {
                  e.preventDefault();
                  onOpen(item);
                })
              }
              data-sheet-cell={id}
              tabIndex={tabIndex}
              className={cn(code, "text-accent-text hover:underline")}
            >
              {item.key}
            </Link>
          </div>
        );
      })}
    </div>
  );
});
