"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ListTree, MoreHorizontal, Trash2 } from "lucide-react";

const itemClass = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";

/**
 * The detail panel's overflow menu ("⋯"): "Jadikan sub-task dari…" (when
 * offered) and the destructive "Hapus task".
 */
export function ItemActionsMenu({
  itemKey,
  disabled,
  onDelete,
  onMakeSubtask,
}: {
  itemKey: string;
  disabled?: boolean;
  onDelete: () => void;
  /** Opens the parent picker; absent when the panel cannot offer it (a 1.1 api, an archived project). */
  onMakeSubtask?: () => void;
}) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger
        disabled={disabled}
        aria-label={`Aksi lain untuk ${itemKey}`}
        className="inline-flex size-11 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:opacity-50 md:size-9"
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-52 rounded-card border border-border bg-surface p-1 shadow-card">
          {onMakeSubtask && (
            <>
              <Menu.Item onSelect={onMakeSubtask} className={`${itemClass} text-text data-[highlighted]:bg-bg`}>
                <ListTree aria-hidden className="size-4 text-muted" />
                Jadikan sub-task dari…
              </Menu.Item>
              <Menu.Separator className="my-1 h-px bg-border" />
            </>
          )}
          <Menu.Item onSelect={onDelete} className={`${itemClass} text-danger data-[highlighted]:bg-danger-bg`}>
            <Trash2 aria-hidden className="size-4" />
            Hapus task
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
