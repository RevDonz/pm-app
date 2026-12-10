"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal, Trash2 } from "lucide-react";

/** The detail panel's overflow menu ("⋯"). Today it holds the destructive "Hapus task". */
export function ItemActionsMenu({ itemKey, disabled, onDelete }: { itemKey: string; disabled?: boolean; onDelete: () => void }) {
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
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-44 rounded-card border border-border bg-surface p-1 shadow-card">
          <Menu.Item
            onSelect={onDelete}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold text-danger outline-none data-[highlighted]:bg-danger-bg md:min-h-9"
          >
            <Trash2 aria-hidden className="size-4" />
            Hapus task
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
