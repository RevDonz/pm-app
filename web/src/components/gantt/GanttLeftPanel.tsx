import { TriangleAlert } from "lucide-react";
import { AssigneeAvatars } from "@/components/board/Card";
import { ParentLine } from "@/components/board/MetaChips";
import { cn } from "@/components/ui/cn";
import type { Item, Member } from "@/lib/types";
import { TaskLink } from "./TaskLink";

/** The left panel's width: the key on phones, key and title from 768 px, the assignees too from 1440 px (spec §5.4). */
// 90rem = 1440 px: Tailwind orders breakpoints of one unit only, and md is in rem.
export const GANTT_VARS = "[--gantt-panel:120px] md:[--gantt-panel:240px] min-[90rem]:[--gantt-panel:320px]";
/** Row height: 40 px, 44 px on phones (touch). */
export const ganttRowHeight = (narrow: boolean) => (narrow ? 44 : 40);

/** The panel's own corner of the header: above the sticky header and the sticky panel. */
export function GanttCorner() {
  return (
    <div data-gantt-corner="" className="sticky left-0 z-10 flex w-[var(--gantt-panel)] shrink-0 items-end border-b border-r border-border bg-surface px-3 pb-2 text-xs font-semibold uppercase tracking-wide text-muted">
      Task
    </div>
  );
}

/**
 * A row's part of the left panel. Its link is for the mouse and for reading on; the tab stop is the bar,
 * whose name says the same and more. The class never changes with the content: flashRemote adds its own here.
 */
export function GanttLeftCell({ item, depth, parentKey, parentAbove, statusName, conflict, members, href, onOpen }: {
  item: Item;
  depth: 0 | 1;
  /** Its parent has no row here: "↳ BIL-140". */
  parentKey?: string;
  /** The key of the parent it is indented under. */
  parentAbove?: string;
  statusName: string;
  /** It starts before a blocker is due: also marked here, where the bar may be out of sight. */
  conflict: boolean;
  members: Map<string, Member>;
  href: string;
  onOpen?: (item: Item) => void;
}) {
  return (
    <div role="gridcell" data-gantt-cell="" className="sticky left-0 z-20 flex w-[var(--gantt-panel)] shrink-0 items-center gap-2 border-b border-r border-border bg-surface px-3 group-hover:bg-bg">
      <TaskLink item={item} href={href} onOpen={onOpen} tabIndex={-1} title={`${item.key} ${item.title}`} className={cn("flex h-full min-w-0 flex-1 flex-col justify-center hover:underline", depth === 1 && "pl-3 md:pl-5")}>
        <span className="flex min-w-0 items-baseline gap-2">
          {/* A long code wraps on phones ("PRODUKSI-" / "1204") rather than losing its number. */}
          <span className="text-xs font-semibold leading-4 text-accent-text [overflow-wrap:anywhere] md:shrink-0">{item.key}</span>
          {conflict && <TriangleAlert aria-hidden className="size-3.5 shrink-0 self-center text-danger" />}
          <span className="truncate text-sm text-text max-md:sr-only">{item.title}</span>
        </span>
        {parentKey && <ParentLine parentKey={parentKey} className="truncate" />}
        {parentAbove && <span className="sr-only">Sub-task dari {parentAbove}</span>}
        <span className="sr-only">Status: {statusName}</span>
      </TaskLink>
      <span className="hidden shrink-0 min-[90rem]:block">
        <AssigneeAvatars ids={item.assignee_ids} members={members} />
      </span>
    </div>
  );
}
