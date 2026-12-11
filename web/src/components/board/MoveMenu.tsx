"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ArrowRightLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { categoryEmoji } from "@/lib/board";
import type { Item, Status } from "@/lib/types";
import { cn } from "@/components/ui/cn";

export interface MoveMenuProps {
  item: Item;
  /** In board order. */
  statuses: Status[];
  disabled?: boolean;
  onSelect: (status: Status) => void;
  className?: string;
  revealOnHover?: boolean;
}

/**
 * "Pindahkan ke…": moving a card without dragging (touch screens, or anyone who
 * prefers a menu). It goes through the same interceptor and move path as a drop.
 *
 * Radix's menu (a root, its providers and an anchor per instance) was about 40 %
 * of the time to mount a card, and a board mounts a page of cards per column on
 * every filter change. Until the button is about to be used it is a plain
 * button that looks and reads the same (name, aria-haspopup, aria-expanded,
 * data-state); the pointer moving onto it or the focus reaching it swaps in the
 * real menu (focus kept), and a press or Enter/Space/ArrowDown on the plain
 * button opens it at once.
 */
export function MoveMenu({ item, statuses, disabled, onSelect, className, revealOnHover = false }: MoveMenuProps) {
  const [armed, setArmed] = useState<{ open: boolean; focus: boolean } | null>(null);
  const classes = cn(
    "inline-flex size-11 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out",
    "hover:bg-bg hover:text-text disabled:opacity-50 md:size-9",
    // On a desktop card with a pointer that can hover, the button appears on hover and focus (the parent has `group`);
    // touch tablets (no hover) always see it.
    revealOnHover &&
      "[@media(hover:hover)]:md:opacity-0 [@media(hover:hover)]:md:focus-visible:opacity-100 [@media(hover:hover)]:md:data-[state=open]:opacity-100 [@media(hover:hover)]:md:group-focus-within:opacity-100 [@media(hover:hover)]:md:group-hover:opacity-100",
    className,
  );
  const label = `Pindahkan ${item.key} ke…`;
  if (!armed) {
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={false}
        data-state="closed"
        className={classes}
        onPointerEnter={() => setArmed((a) => a ?? { open: false, focus: false })}
        onFocus={() => setArmed((a) => a ?? { open: false, focus: true })}
        onPointerDown={(e) => {
          // Like Radix's trigger: the primary button without Ctrl (a macOS right click) opens.
          if (e.button !== 0 || e.ctrlKey) return;
          e.preventDefault();
          setArmed({ open: true, focus: false });
        }}
        onKeyDown={(e) => {
          if (!["Enter", " ", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          setArmed({ open: true, focus: true });
        }}
      >
        <ArrowRightLeft aria-hidden className="size-4" />
      </button>
    );
  }
  return <ArmedMoveMenu item={item} statuses={statuses} disabled={disabled} onSelect={onSelect} className={classes} label={label} {...armed} />;
}

function ArmedMoveMenu({
  item,
  statuses,
  disabled,
  onSelect,
  className,
  label,
  open,
  focus,
}: Omit<MoveMenuProps, "revealOnHover"> & { label: string; open: boolean; focus: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  // The plain button had the focus and left the document: give it to the real trigger.
  useEffect(() => {
    if (focus && !open && (document.activeElement === null || document.activeElement === document.body)) trigger.current?.focus();
  }, [focus, open]);
  return (
    <Menu.Root defaultOpen={open}>
      <Menu.Trigger ref={trigger} disabled={disabled} aria-label={label} className={className}>
        <ArrowRightLeft aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-52 rounded-card border border-border bg-surface p-1 shadow-card">
          <Menu.Label className="px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted">Pindahkan ke…</Menu.Label>
          {statuses.map((s) => {
            const here = s.id === item.status_id;
            return (
              <Menu.Item
                key={s.id}
                disabled={here}
                onSelect={() => onSelect(s)}
                aria-current={here || undefined}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm outline-none data-[disabled]:cursor-default data-[disabled]:text-muted data-[highlighted]:bg-bg md:min-h-9"
              >
                <span aria-hidden>{categoryEmoji(s.category)}</span>
                <span className="flex-1">{s.name}</span>
                {here && <span className="text-xs text-muted">sekarang</span>}
              </Menu.Item>
            );
          })}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
