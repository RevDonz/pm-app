import { ArrowLeft, ArrowRight, Check, TriangleAlert } from "lucide-react";
import { memo, useMemo, type CSSProperties } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/Tooltip";
import { CATEGORY_TOKEN, isHatchedCategory, isMutedCategory, MUTED_CATEGORY_OPACITY } from "@/lib/categoryColor";
import { barCut, barGeometry, barName, barTooltip, conflictText, datesText, dayCount, drawnWidth, labelPlace, MILESTONE_HALF, outsideDate, PX_PER_DAY, daysIn, type BarGeom, type GanttZoom, type TaskDates } from "@/lib/gantt";
import type { Item, Member, Status } from "@/lib/types";
import { DependencyHandle } from "./DependencyHandle";
import { GanttLeftCell } from "./GanttLeftPanel";
import { GANTT_EDIT_HINT } from "./hints";
import { TaskLink } from "./TaskLink";

export interface GanttBarProps {
  item: Item;
  status: Status | undefined;
  rangeStart: string;
  rangeEnd: string;
  zoom: GanttZoom;
  /** The keys of its open blockers, as text. */
  blockedBy?: string;
  /** Those it conflicts with ("Bentrok"). */
  conflictWith?: string;
  href: string;
  onOpen?: (item: Item) => void;
  /** The timeline's one tab stop is this bar. */
  tabStop: boolean;
  /** The id of the keyboard hint. */
  hintId: string;
  /** Dates can be changed here: the bar can be dragged, also by its ends and by the dot. */
  editable: boolean;
  /** The dates of a change not saved yet ("" for none), drawn instead of the task's. */
  draftStart?: string;
  draftDue?: string;
  /** A dependency is about to be dropped on it. */
  linkOver: boolean;
}

/** Roughly the width of 12 px semibold text; it only decides on which side of the bar the label goes. */
const textWidth = (chars: number) => chars * 7;
/** max-w-64, the longest label beside a bar. */
const MAX_LABEL = 256;

/**
 * One task on the timeline: a link over the whole row height, as wide as the bar. The fill is the status
 * category's colour and never carries text (the label sits on --surface, inside or beside it).
 */
/** Narrower than this, a bar has its ends to pull beside it: inside, nothing would be left to move it by. */
const NARROW = 24;

export function GanttBar({ item, status, rangeStart, rangeEnd, zoom, blockedBy, conflictWith, href, onOpen, tabStop, hintId, editable, draftStart, draftDue, linkOver }: GanttBarProps) {
  const draft: TaskDates | null = draftStart === undefined && draftDue === undefined ? null : { start_date: draftStart || null, due_date: draftDue || null };
  /** The task as drawn. */
  const shown = draft ? { ...item, ...draft } : item;
  const range = { start: rangeStart, end: rangeEnd };
  const g = barGeometry(shown, range, zoom);
  const category = status?.category ?? "backlog";
  // Its name follows the save, not every step of a change: the live region says the new dates, once.
  const name = barName(item, { blockedBy, conflictWith });
  const label = draft ? `${item.key} · ${datesText(draft)}${draft.start_date && draft.due_date ? ` · ${dayCount({ start: draft.start_date, end: draft.due_date })}` : ""}` : `${item.key} ${item.title}`;
  const focusable = { "data-gantt-bar": item.id, tabIndex: tabStop ? 0 : -1, describedBy: hintId };

  if (!g) {
    // More than three years away, usually a mistyped year: a link at the edge instead of a bar at a wrong date.
    const out = outsideDate(shown, range);
    if (!out) return null;
    const Arrow = out.side === "before" ? ArrowLeft : ArrowRight;
    return (
      <TaskLink
        item={item}
        href={href}
        onOpen={onOpen}
        {...focusable}
        aria-label={`${name}, di luar linimasa: ${out.date}`}
        className={cn("absolute inset-y-0 z-10 flex items-center gap-1.5 text-xs font-semibold text-text", out.side === "before" ? "left-2 flex-row-reverse" : "right-2")}
      >
        <span className="max-w-64 truncate">{label}</span>
        <span className="whitespace-nowrap text-muted">{out.date}</span>
        <Arrow aria-hidden className={cn("size-3.5 shrink-0 text-muted", out.side === "before" && "order-last")} />
      </TaskLink>
    );
  }

  const content = Math.min(textWidth(label.length) + (isMutedCategory(category) ? 28 : 12), MAX_LABEL) + (conflictWith ? textWidth(conflictText(conflictWith).length) + 28 : 0);
  const place = labelPlace(g, content, daysIn(range) * PX_PER_DAY[zoom]);
  return (
    <Tooltip
      content={
        <>
          {barTooltip(shown)}
          {status && <span className="block text-white/80">{status.name}</span>}
          {/* The keys, for someone who came here with them. */}
          {editable && <span className="mt-1 hidden max-w-72 text-white/80 [body:has([data-gantt-bar]:focus-visible)_&]:block">{GANTT_EDIT_HINT}</span>}
        </>
      }
    >
      <TaskLink
        item={item}
        href={href}
        onOpen={onOpen}
        {...focusable}
        data-kind={g.kind}
        draggable={false}
        aria-label={name}
        style={{ left: g.x, width: drawnWidth(g) }}
        className={cn("absolute inset-y-0 z-10 flex items-center rounded-control -outline-offset-2", editable && "cursor-grab select-none [[data-dragging]_&]:cursor-[inherit]")}
      >
        <Shape g={g} category={category} cut={barCut(shown, range)} />
        {linkOver && <span aria-hidden data-link-over="" className={cn("absolute -inset-x-1 top-1/2 h-8 -translate-y-1/2 rounded-control ring-2 ring-accent", g.kind === "milestone" && "left-[calc(50%_-_14px)] right-[calc(50%_-_14px)]")} />}
        <span
          data-place={place}
          className={cn(
            "flex items-center gap-1.5 whitespace-nowrap",
            // Inside a long bar the label stays in sight while the bar runs past the left panel.
            place === "inside" && "sticky left-[calc(var(--gantt-panel)_+_4px)] mx-1 min-w-0",
            place === "after" && (g.kind === "milestone" ? "absolute left-[calc(50%_+_22px)]" : "absolute left-full ml-3.5"),
            place === "before" && (g.kind === "milestone" ? "absolute right-[calc(50%_+_22px)]" : "absolute right-full mr-3.5"),
          )}
        >
          <span className="flex min-w-0 max-w-64 items-center gap-1 rounded-[4px] bg-surface/90 px-1.5 text-xs font-semibold leading-[18px] text-text">
            {category === "done" && <Check aria-hidden className="size-3 shrink-0" />}
            <span className={cn("truncate", category === "cancelled" && "line-through")}>{label}</span>
          </span>
          {conflictWith && (
            // Beside the bar the mark comes first: the title is in the left panel too.
            <span data-gantt-conflict="" className={cn(place === "after" && "-order-1", "inline-flex shrink-0 items-center gap-1 rounded-chip border border-danger bg-surface px-2 text-[11px] font-semibold leading-4 text-danger")}>
              <TriangleAlert aria-hidden className="size-3" />
              {conflictText(conflictWith)}
            </span>
          )}
        </span>
        {editable && <Handles g={g} />}
      </TaskLink>
    </Tooltip>
  );
}

/** The bar's ends, and the dot that draws a dependency. A milestone has no length: it is only moved. */
function Handles({ g }: { g: BarGeom }) {
  if (g.kind === "milestone") return <DependencyHandle className="left-[calc(50%_+_7px)]" />;
  const narrow = drawnWidth(g) < NARROW;
  return (
    <>
      <span aria-hidden data-drag="start" className={cn("absolute inset-y-1 w-2 cursor-ew-resize [[data-dragging]_&]:cursor-[inherit]", narrow ? "right-full" : "left-0")} />
      <span aria-hidden data-drag="end" className={cn("absolute inset-y-1 w-2 cursor-ew-resize [[data-dragging]_&]:cursor-[inherit]", narrow ? "left-full" : "right-0")} />
      <DependencyHandle className={narrow ? "left-[calc(100%_+_6px)]" : "left-full"} />
    </>
  );
}

/** The bar's drawing: a filled bar, a diamond on the due date, or one day fading out (no due date yet). */
function Shape({ g, category, cut }: { g: BarGeom; category: Status["category"]; cut: { start: boolean; end: boolean } }) {
  const hatched = isHatchedCategory(category);
  const style: CSSProperties = { opacity: isMutedCategory(category) ? MUTED_CATEGORY_OPACITY : undefined };
  if (!hatched) style.backgroundColor = CATEGORY_TOKEN[category];
  if (g.kind === "start-only") style.maskImage = "linear-gradient(to right, #000 25%, transparent)";
  if (g.kind === "milestone") {
    const side = MILESTONE_HALF * Math.SQRT2;
    return <span aria-hidden style={{ ...style, width: side, height: side, marginLeft: -side / 2 }} className={cn("absolute left-1/2 rotate-45 rounded-[2px]", hatched && "cat-hatch")} />;
  }
  return (
    <span
      aria-hidden
      style={style}
      // Square where the edge of the timeline cuts the bar off: it goes on.
      className={cn("absolute inset-x-0 h-6", !cut.start && "rounded-l-[5px]", !cut.end && g.kind === "range" && "rounded-r-[5px]", hatched && "cat-hatch")}
    />
  );
}

export interface GanttRowProps extends GanttBarProps {
  depth: 0 | 1;
  parentKey?: string;
  parentAbove?: string;
  index: number;
  height: number;
  members: Map<string, Member>;
}

/** One row of the grid: the left panel's cell and the bar. Every prop is a primitive or a stable object, so an event renders only the rows it changed. */
export const GanttRow = memo(function GanttRow({ depth, parentKey, parentAbove, index, height, members, ...bar }: GanttRowProps) {
  const { item, status, href, onOpen } = bar;
  const style = useMemo(() => ({ top: index * height, height }), [index, height]);
  return (
    // The class never changes: flashRemote adds its own here (globals.css draws it on the left cell).
    <div role="row" data-gantt-row={index} data-item-id={item.id} aria-rowindex={index + 1} style={style} className="group absolute inset-x-0 flex hover:bg-accent/5">
      <GanttLeftCell item={item} depth={depth} parentKey={parentKey} parentAbove={parentAbove} statusName={status?.name ?? ""} conflict={!!bar.conflictWith} members={members} href={href} onOpen={onOpen} />
      <div role="gridcell" className="relative min-w-0 flex-1 overflow-x-clip border-b border-border">
        <GanttBar {...bar} />
      </div>
    </div>
  );
});
