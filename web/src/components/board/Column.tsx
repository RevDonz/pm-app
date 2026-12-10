"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { canQuickAdd, categoryEmoji } from "@/lib/board";
import type { Item, Member, Status } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { Card } from "./Card";
import { QuickAdd } from "./QuickAdd";

export interface ColumnProps {
  status: Status;
  items: Item[];
  members: Member[];
  memberMap: Map<string, Member>;
  now: number;
  hrefFor: (item: Item) => string;
  onQuickAdd: (text: string, statusId: string) => Promise<string | null>;
  quickAddDisabled: boolean;
  quickAddRef?: (el: HTMLInputElement | null) => void;
  collapsed?: boolean;
  onToggle?: () => void;
}

export function Column({
  status,
  items,
  members,
  memberMap,
  now,
  hrefFor,
  onQuickAdd,
  quickAddDisabled,
  quickAddRef,
  collapsed,
  onToggle,
}: ColumnProps) {
  const headingId = `col-${status.id}`;
  const title = (
    <>
      <span aria-hidden>{categoryEmoji(status.category)}</span>
      <span className="min-w-0 flex-1 truncate text-left">{status.name}</span>
      <span className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">
        {items.length}
        <span className="sr-only"> task</span>
      </span>
    </>
  );

  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        "flex shrink-0 flex-col gap-2 rounded-card border border-border bg-bg/60 p-2",
        collapsed ? "w-56" : "w-72",
      )}
    >
      <h3 id={headingId} className="text-lg font-bold">
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={!collapsed}
            className="flex min-h-11 w-full items-center gap-2 rounded-control px-2 hover:bg-bg md:min-h-9"
          >
            {collapsed ? <ChevronRight aria-hidden className="size-4 text-muted" /> : <ChevronDown aria-hidden className="size-4 text-muted" />}
            {title}
          </button>
        ) : (
          <span className="flex min-h-9 items-center gap-2 px-2">{title}</span>
        )}
      </h3>
      {!collapsed && (
        <>
          {canQuickAdd(status.category) && (
            <QuickAdd
              label={`Tambah task di ${status.name}`}
              members={members}
              disabled={quickAddDisabled}
              inputRef={quickAddRef}
              onSubmit={(text) => onQuickAdd(text, status.id)}
            />
          )}
          {items.length === 0 ? (
            <p className="rounded-card border border-dashed border-border px-3 py-6 text-center text-sm text-muted">Belum ada task</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((it) => (
                <Card key={it.id} item={it} category={status.category} members={memberMap} href={hrefFor(it)} now={now} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
