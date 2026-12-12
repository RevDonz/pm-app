"use client";

import { AlertCircle, Check } from "lucide-react";
import Link from "next/link";
import { memo } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import { cn } from "@/components/ui/cn";
import { TYPE_GLYPH, TYPE_NAME } from "@/lib/board";
import { CATEGORY_TINT_CLASS, isHatchedCategory, isMutedCategory } from "@/lib/categoryColor";
import { CATEGORY_LABEL } from "@/lib/statuses";
import type { Item, StatusCategory } from "@/lib/types";

/** "cell": one line in a day of the month grid; "narrow": two lines in a day too narrow for that; "list": the day's popover; "row": a 44 px row on phones. */
export type ChipSize = "cell" | "narrow" | "list" | "row";

export interface CalendarChipProps {
  item: Item;
  category: StatusCategory;
  overdue: boolean;
  /** The task's URL (?item=KEY); a plain click calls onOpen instead. */
  href: string;
  onOpen: (item: Item) => void;
  size?: ChipSize;
  tabIndex?: number;
}

const SIZE: Record<ChipSize, string> = {
  cell: "h-[22px] items-center gap-1 rounded-[6px] px-1 text-xs",
  narrow: "h-[34px] flex-col items-start rounded-[6px] px-1 text-xs leading-4",
  list: "min-h-8 items-center gap-1.5 rounded-control px-2 text-sm",
  row: "min-h-11 items-center gap-2 rounded-control px-3 text-base",
};

/** "BIL-142 Judul · Review · Lewat tenggat" */
const chipTitle = (it: Item, category: StatusCategory, overdue: boolean) => `${it.key} ${it.title} · ${CATEGORY_LABEL[category]}${overdue ? " · Lewat tenggat" : ""}`;

/**
 * A task on its due date (spec §5.3): type emoji, key and title on its category's tint. Closed work is muted
 * with a ✓ (Dibatalkan also struck through); a late task has the danger border and icon. The category is also
 * said in words: the tooltip and screen readers everywhere, on the chip itself where there is room.
 */
export const CalendarChip = memo(function CalendarChip({ item, category, overdue, href, onOpen, size = "cell", tabIndex }: CalendarChipProps) {
  const closed = isMutedCategory(category);
  const temp = isTempItem(item);
  const Mark = closed ? Check : overdue ? AlertCircle : null;
  const glyph = TYPE_GLYPH[item.type];
  const roomy = size === "list" || size === "row";
  const className = cn(
    "flex w-full min-w-0 border",
    SIZE[size],
    closed ? "border-border bg-surface text-muted" : CATEGORY_TINT_CLASS[category],
    !closed && (overdue ? "border-danger" : "border-transparent"),
  );
  const mark = Mark && <Mark aria-hidden className={cn("size-3 shrink-0", overdue && "text-danger")} />;
  const emoji = glyph && (
    <span aria-hidden className="shrink-0">
      {glyph}
    </span>
  );
  const type = glyph && <span className="sr-only">{TYPE_NAME[item.type]} </span>;
  const key = <span className="font-semibold">{item.key}</span>;
  const title = <span className={cn(isHatchedCategory(category) && "line-through")}>{item.title}</span>;
  const state = (roomy ? "" : `, ${CATEGORY_LABEL[category].toLowerCase()}`) + (overdue ? ", lewat tenggat" : "");
  const body = (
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
          {emoji}
          <span className="min-w-0 truncate">
            {type}
            {key} {title}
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
  return (
    <li data-item-id={item.id} className="min-w-0">
      {temp ? (
        <div aria-busy="true" className={cn(className, "opacity-70")}>
          {body}
        </div>
      ) : (
        <Link
          href={href}
          scroll={false}
          prefetch={false}
          draggable={false}
          title={chipTitle(item, category, overdue)}
          tabIndex={tabIndex}
          onNavigate={(e) => {
            e.preventDefault();
            onOpen(item);
          }}
          className={cn(className, "transition-colors duration-150 ease-out", overdue ? "hover:bg-danger-bg" : "hover:border-border-strong")}
        >
          {body}
        </Link>
      )}
    </li>
  );
});
