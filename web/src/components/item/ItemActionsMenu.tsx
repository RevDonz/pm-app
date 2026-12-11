"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Archive, Link2, ListTree, MoreHorizontal, Trash2 } from "lucide-react";

const itemClass = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";

/**
 * The detail panel's overflow menu ("⋯"): "Jadikan sub-task dari…" (when
 * offered), "Salin tautan", "Arsipkan" (when offered; disabled with its reason
 * shown under it for a task that cannot be archived) and the destructive
 * "Hapus task" (absent on a read-only task).
 */
export function ItemActionsMenu({
  itemKey,
  disabled,
  onDelete,
  onMakeSubtask,
  onCopyLink,
  archive,
}: {
  itemKey: string;
  disabled?: boolean;
  /** Absent on a read-only task (archived, or of an archived project). */
  onDelete?: () => void;
  /** Opens the parent picker; absent when the panel cannot offer it (a 1.1 api, an archived project). */
  onMakeSubtask?: () => void;
  onCopyLink?: () => void;
  /**
   * Arsipkan: `reason` (lib/archive archiveBlockReason) disables it and is shown
   * under it. Absent: no entry (a 1.1 api, an intake request, a read-only task).
   */
  archive?: { reason: string | null; onArchive: () => void };
}) {
  const blocked = archive?.reason ?? null;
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
        <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-52 max-w-[min(20rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-1 shadow-card">
          {onMakeSubtask && (
            <Menu.Item onSelect={onMakeSubtask} className={`${itemClass} text-text data-[highlighted]:bg-bg`}>
              <ListTree aria-hidden className="size-4 text-muted" />
              Jadikan sub-task dari…
            </Menu.Item>
          )}
          {onCopyLink && (
            <Menu.Item onSelect={onCopyLink} className={`${itemClass} text-text data-[highlighted]:bg-bg`}>
              <Link2 aria-hidden className="size-4 text-muted" />
              Salin tautan
            </Menu.Item>
          )}
          {archive &&
            (blocked ? (
              // Not `disabled`: a disabled item is skipped by the arrow keys, and the reason must stay reachable.
              <Menu.Item
                aria-disabled="true"
                data-archive-blocked=""
                onSelect={(e) => e.preventDefault()}
                className="flex min-h-11 cursor-not-allowed items-start gap-2 rounded-control px-3 py-2 text-sm outline-none data-[highlighted]:bg-bg md:min-h-9"
              >
                <Archive aria-hidden className="mt-0.5 size-4 shrink-0 text-muted/70" />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-semibold text-muted">Arsipkan</span>
                  <span className="text-xs leading-snug text-muted">{blocked}</span>
                </span>
              </Menu.Item>
            ) : (
              <Menu.Item onSelect={archive.onArchive} className={`${itemClass} text-text data-[highlighted]:bg-bg`}>
                <Archive aria-hidden className="size-4 text-muted" />
                Arsipkan
              </Menu.Item>
            ))}
          {onDelete && (
            <>
              <Menu.Separator className="my-1 h-px bg-border" />
              <Menu.Item onSelect={onDelete} className={`${itemClass} text-danger data-[highlighted]:bg-danger-bg`}>
                <Trash2 aria-hidden className="size-4" />
                Hapus task
              </Menu.Item>
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
