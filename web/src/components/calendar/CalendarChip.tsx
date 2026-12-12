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

export interface CalendarChipProps {
  item: Item;
  category: StatusCategory;
  overdue: boolean;
  /** The task's URL (?item=KEY); a plain click calls onOpen instead. */
  href: string;
  onOpen: (item: Item) => void;
  /** "cell": one line in a day of the month grid; "list": the day's popover; "row": a 44 px row on phones. */
  size?: "cell" | "list" | "row";
  tabIndex?: number;
}

const SIZE = {
  // 768–1023 px: a day is some 65 px wide. The key comes first there: less padding, the emoji for screen readers only.
  cell: "h-[22px] gap-1 rounded-[6px] px-1 text-xs max-lg:gap-0.5 max-lg:px-0.5 max-lg:tracking-tight",
  list: "min-h-8 gap-1.5 rounded-control px-2 text-sm",
  row: "min-h-11 gap-2 rounded-control px-3 text-base",
};

/**
 * A task on its due date (spec §5.3): type emoji, key and title on its category's tint. Closed work is muted
 * with a ✓ (Dibatalkan also struck through); a late task has the danger border and icon. Screen readers get
 * the words.
 */
export const CalendarChip = memo(function CalendarChip({ item, category, overdue, href, onOpen, size = "cell", tabIndex }: CalendarChipProps) {
  const closed = isMutedCategory(category);
  const temp = isTempItem(item);
  const Mark = closed ? Check : overdue ? AlertCircle : null;
  const glyph = TYPE_GLYPH[item.type];
  const className = cn(
    "flex w-full min-w-0 items-center border",
    SIZE[size],
    closed ? "border-border bg-surface text-muted" : CATEGORY_TINT_CLASS[category],
    !closed && (overdue ? "border-danger" : "border-transparent"),
  );
  const body = (
    <>
      {Mark && <Mark aria-hidden className={cn("size-3 shrink-0", overdue && "text-danger")} />}
      {glyph && (
        <span aria-hidden className={cn("shrink-0", size === "cell" && "max-lg:hidden")}>
          {glyph}
        </span>
      )}
      <span className="min-w-0 truncate">
        {glyph && <span className="sr-only">{TYPE_NAME[item.type]} </span>}
        <span className="font-semibold">{item.key}</span> <span className={cn(isHatchedCategory(category) && "line-through")}>{item.title}</span>
      </span>
      {(closed || overdue) && <span className="sr-only">, {closed ? CATEGORY_LABEL[category].toLowerCase() : "lewat tenggat"}</span>}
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
          title={`${item.key} ${item.title}`}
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
