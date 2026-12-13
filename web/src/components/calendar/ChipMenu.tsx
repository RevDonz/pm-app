"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { CalendarClock, CalendarOff, MoreHorizontal } from "lucide-react";
import { useState } from "react";
import type { Item } from "@/lib/types";
import type { ChipActions } from "./chipActions";

export interface ChipMenuProps extends Pick<ChipActions, "onPickDate" | "onClear"> {
  item: Item;
  disabled: boolean;
  tabIndex?: number;
  className: string;
}

const ITEM = "flex min-h-9 cursor-pointer items-center gap-2 rounded-control px-3 text-sm text-text outline-none data-[highlighted]:bg-bg [@media(hover:none)]:min-h-11";

/**
 * ⋯ on a chip: everything dragging it does, without dragging (WCAG 2.5.7). Like the board's MoveMenu it is a
 * plain button until it is about to be used, since a month mounts a hundred of them.
 */
export function ChipMenu({ item, disabled, tabIndex, className, onPickDate, onClear }: ChipMenuProps) {
  const [armed, setArmed] = useState<{ open: boolean } | null>(null);
  const label = `Menu ${item.key}`;
  const icon = <MoreHorizontal aria-hidden className="size-4" />;
  if (!armed)
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={false}
        data-state="closed"
        tabIndex={tabIndex}
        className={className}
        onPointerEnter={() => setArmed((a) => a ?? { open: false })}
        onPointerDown={(e) => {
          if (e.button !== 0 || e.ctrlKey) return;
          e.preventDefault();
          setArmed({ open: true });
        }}
        onKeyDown={(e) => {
          if (!["Enter", " ", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          setArmed({ open: true });
        }}
        onClick={(e) => {
          if (e.detail === 0) setArmed({ open: true });
        }}
      >
        {icon}
      </button>
    );
  return (
    <Menu.Root defaultOpen={armed.open}>
      <Menu.Trigger disabled={disabled} aria-label={label} tabIndex={tabIndex} className={className}>
        {icon}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className="z-[70] min-w-48 rounded-card border border-border bg-surface p-1 shadow-card">
          {/* Once the menu is closing: its focus return would fight the dialog's. */}
          <Menu.Item onSelect={() => setTimeout(() => onPickDate(item), 0)} className={ITEM}>
            <CalendarClock aria-hidden className="size-4 text-muted" />
            {item.due_date ? "Pindah ke tanggal…" : "Atur tenggat…"}
          </Menu.Item>
          {item.due_date && (
            <Menu.Item onSelect={() => setTimeout(() => onClear(item), 0)} className={ITEM}>
              <CalendarOff aria-hidden className="size-4 text-muted" />
              Hapus tenggat
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
