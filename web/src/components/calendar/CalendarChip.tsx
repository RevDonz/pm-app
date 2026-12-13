"use client";

import { useDraggable } from "@dnd-kit/core";
import { AlertCircle, Check } from "lucide-react";
import Link from "next/link";
import { memo, useContext, type ComponentProps, type ReactNode } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import { cn } from "@/components/ui/cn";
import { TYPE_GLYPH, TYPE_NAME } from "@/lib/board";
import { CATEGORY_TINT_CLASS, isHatchedCategory, isMutedCategory } from "@/lib/categoryColor";
import { CATEGORY_LABEL } from "@/lib/statuses";
import type { Item, StatusCategory } from "@/lib/types";
import { ChipActionsContext, type ChipActions } from "./chipActions";
import { ChipMenu } from "./ChipMenu";
import { chipDragId } from "./useCalendarDnd";

/** "cell": one line in a day of the month grid; "narrow": two lines in a day too narrow for that; "list": the day's popover; "tray": Tanpa tenggat; "row": a 44 px row on phones. */
export type ChipSize = "cell" | "narrow" | "list" | "tray" | "row";

export interface CalendarChipProps {
  item: Item;
  category: StatusCategory;
  overdue: boolean;
  /** The task's URL (?item=KEY); a plain click calls onOpen instead. */
  href: string;
  onOpen: (item: Item) => void;
  size?: ChipSize;
  tabIndex?: number;
  /** "tray": where its row is in the virtualised list. */
  top?: number;
}

const SIZE: Record<ChipSize, string> = {
  cell: "h-[22px] items-center gap-1 rounded-[6px] px-1 text-xs",
  narrow: "h-[34px] flex-col items-start rounded-[6px] px-1 text-xs leading-4",
  list: "min-h-8 items-center gap-1.5 rounded-control px-2 text-sm [@media(hover:none)]:min-h-11",
  tray: "h-9 items-center gap-1.5 rounded-control px-2 text-sm [@media(hover:none)]:h-11",
  row: "min-h-11 items-center gap-2 rounded-control px-3 text-base",
};

/** "BIL-142 Judul · Review · Lewat tenggat" */
const chipTitle = (it: Item, category: StatusCategory, overdue: boolean) => `${it.key} ${it.title} · ${CATEGORY_LABEL[category]}${overdue ? " · Lewat tenggat" : ""}`;

function faceClass(category: StatusCategory, overdue: boolean, size: ChipSize): string {
  const closed = isMutedCategory(category);
  return cn(
    "flex w-full min-w-0 border",
    SIZE[size],
    closed ? "border-border bg-surface text-muted" : CATEGORY_TINT_CLASS[category],
    !closed && (overdue ? "border-danger" : "border-transparent"),
  );
}

function ChipBody({ item, category, overdue, size }: Pick<CalendarChipProps, "item" | "category" | "overdue"> & { size: ChipSize }) {
  const closed = isMutedCategory(category);
  const Mark = closed ? Check : overdue ? AlertCircle : null;
  const glyph = TYPE_GLYPH[item.type];
  const roomy = size === "list" || size === "row";
  const mark = Mark && <Mark aria-hidden className={cn("size-3 shrink-0", overdue && "text-danger")} />;
  const type = glyph && <span className="sr-only">{TYPE_NAME[item.type]} </span>;
  const title = <span className={cn(isHatchedCategory(category) && "line-through")}>{item.title}</span>;
  const state = (roomy ? "" : `, ${CATEGORY_LABEL[category].toLowerCase()}`) + (overdue ? ", lewat tenggat" : "");
  return (
    <>
      {size === "narrow" ? (
        <>
          <span className="max-w-full truncate font-semibold">{item.key}</span>
          <span className="flex w-full min-w-0 items-center gap-0.5">
            {mark}
            {type}
            <span className="min-w-0 truncate">{title}</span>
          </span>
        </>
      ) : (
        <>
          {mark}
          {glyph && (
            <span aria-hidden className="shrink-0">
              {glyph}
            </span>
          )}
          <span className="min-w-0 truncate">
            {type}
            <span className="font-semibold">{item.key}</span> {title}
          </span>
        </>
      )}
      {roomy && (
        <>
          <span className="sr-only">, </span>
          {/* Not --muted on a tint: below 4.5:1 in light. */}
          <span className={cn("ml-auto shrink-0 text-xs", closed ? "text-muted" : "text-text/75")}>{CATEGORY_LABEL[category]}</span>
        </>
      )}
      {state && <span className="sr-only">{state}</span>}
    </>
  );
}

/** What follows the pointer (DragOverlay). Not interactive. */
export function ChipPreview({ item, category, overdue, size }: Pick<CalendarChipProps, "item" | "category" | "overdue"> & { size: ChipSize }) {
  return (
    <div className="cursor-grabbing rounded-control bg-surface shadow-lg ring-2 ring-accent">
      <div className={faceClass(category, overdue, size)}>
        <ChipBody item={item} category={category} overdue={overdue} size={size} />
      </div>
    </div>
  );
}

interface FaceProps extends Omit<CalendarChipProps, "top"> {
  size: ChipSize;
  activatorRef?: (el: HTMLElement | null) => void;
  listeners?: ReturnType<typeof useDraggable>["listeners"];
  roleDescription?: string;
  describedBy?: string;
}

/** The link itself, memoised apart: a drag renders every draggable chip each time the day under it changes. */
const ChipLink = memo(function ChipLink({ item, category, overdue, href, onOpen, size, tabIndex, activatorRef, listeners, roleDescription, describedBy }: FaceProps) {
  return (
    <Link
      ref={activatorRef as ComponentProps<typeof Link>["ref"]}
      href={href}
      scroll={false}
      prefetch={false}
      draggable={false}
      title={chipTitle(item, category, overdue)}
      tabIndex={tabIndex}
      aria-roledescription={roleDescription}
      aria-describedby={describedBy}
      {...listeners}
      onNavigate={(e) => {
        e.preventDefault();
        onOpen(item);
      }}
      className={cn(
        faceClass(category, overdue, size),
        "transition-colors duration-150 ease-out",
        overdue ? "hover:bg-danger-bg" : "hover:border-border-strong",
        listeners && "cursor-grab select-none active:cursor-grabbing [-webkit-touch-callout:none]",
      )}
    >
      <ChipBody item={item} category={category} overdue={overdue} size={size} />
    </Link>
  );
});

/** In a cell the ⋯ lies over the end of the chip while that is hovered or focused; a finger has the day's list, where it is 44 px. */
const MENU_IN_CELL =
  "absolute right-0 bottom-0 inline-flex size-6 items-center justify-center rounded-[6px] border border-border bg-surface text-muted hover:text-text disabled:hidden " +
  "opacity-0 focus-visible:opacity-100 group-hover/chip:opacity-100 group-focus-within/chip:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:hidden";
const MENU_IN_LIST =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text disabled:opacity-50 data-[state=open]:bg-bg [@media(hover:none)]:size-11";

function ChipItem({ itemId, size, top, className, children }: { itemId: string; size: ChipSize; top?: number; className?: string; children: ReactNode }) {
  const listed = size === "list" || size === "tray";
  return (
    <li
      data-item-id={itemId}
      style={top === undefined ? undefined : { top }}
      className={cn("group/chip min-w-0", size === "tray" ? "absolute inset-x-0" : "relative", listed && "flex items-center gap-1", className)}
    >
      {children}
    </li>
  );
}

function MovableChip({ actions, top, ...chip }: CalendarChipProps & { size: ChipSize; actions: ChipActions }) {
  const { item, size, tabIndex } = chip;
  const disabled = actions.locked || actions.pending.has(item.id);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: chipDragId(size === "list" || size === "tray" ? size : "cell", item.id),
    disabled,
    attributes: { roleDescription: "bisa diseret" },
  });
  // No keyboard lift from the day's popover: it covers other days, and the arrows would count from one of
  // those, not from the task's own. ⋯ "Pindah ke tanggal…" is the keyboard path there.
  const keys = size !== "list";
  const pointer = listeners && { onMouseDown: listeners.onMouseDown, onTouchStart: listeners.onTouchStart };
  return (
    <ChipItem itemId={item.id} size={size} top={top} className={cn(isDragging && "opacity-40")}>
      <span ref={setNodeRef} className="block min-w-0 flex-1">
        <ChipLink {...chip} activatorRef={setActivatorNodeRef} listeners={keys ? listeners : pointer} roleDescription={disabled ? undefined : attributes["aria-roledescription"]} describedBy={disabled || !keys ? undefined : attributes["aria-describedby"]} />
      </span>
      <ChipMenu
        item={item}
        disabled={disabled}
        tabIndex={tabIndex}
        onPickDate={actions.onPickDate}
        onClear={actions.onClear}
        className={size === "list" || size === "tray" ? MENU_IN_LIST : MENU_IN_CELL}
      />
    </ChipItem>
  );
}

/**
 * A task on its due date (spec §5.3): type emoji, key and title on its category's tint. Closed work is muted
 * with a ✓ (Dibatalkan also struck through); a late task has the danger border and icon. The category is also
 * said in words: the tooltip and screen readers everywhere, on the chip itself where there is room.
 * Inside a ChipActionsContext it can be dragged (the link is the handle, Space lifts it) and has a ⋯ menu.
 */
export const CalendarChip = memo(function CalendarChip({ size = "cell", top, ...chip }: CalendarChipProps) {
  const actions = useContext(ChipActionsContext);
  const { item, category, overdue } = chip;
  if (isTempItem(item))
    return (
      <ChipItem itemId={item.id} size={size} top={top}>
        <div aria-busy="true" className={cn(faceClass(category, overdue, size), "opacity-70")}>
          <ChipBody item={item} category={category} overdue={overdue} size={size} />
        </div>
      </ChipItem>
    );
  if (actions) return <MovableChip {...chip} size={size} top={top} actions={actions} />;
  return (
    <ChipItem itemId={item.id} size={size} top={top}>
      <ChipLink {...chip} size={size} />
    </ChipItem>
  );
});
