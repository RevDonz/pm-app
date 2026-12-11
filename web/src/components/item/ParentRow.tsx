"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useItemById } from "@/lib/lookup";
import type { ProjectRef } from "@/lib/search";
import type { Item } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { TaskPicker } from "./TaskPicker";
import type { FieldName } from "./useItemPatch";

type Save = (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;

// invalid_parent cases (items/subtasks.go), checked here first so the common cases need no round trip. The
// wording of PARENT_IS_SUBTASK is the UI Designer's (it names the chosen task); the others match the api.
export const PARENT_SELF = "Task tidak bisa menjadi induk dirinya sendiri.";
export const PARENT_IS_SUBTASK = "Task itu sudah sub-task, jadi tidak bisa menjadi induk.";
export const ITEM_HAS_SUBTASKS = "Task yang punya sub-task tidak bisa dijadikan sub-task.";

export interface ParentRowProps {
  item: Item;
  /** The parent when it is on the board. */
  parent: Item | undefined;
  /** The project on screen (a parent off the board is looked up in it). */
  project: ProjectRef;
  hrefFor?: (it: Item) => string;
  onOpen?: (it: Item) => void;
  save: Save;
  error?: string;
  disabled: boolean;
  /** A read-only task: the link only, no "Lepas dari induk". */
  readOnly?: boolean;
}

/** "↳ Sub-task dari BIL-140 Judul induk" (a link) + "Lepas dari induk", under the title of a sub-task. */
export function ParentRow({ item, parent, project, hrefFor, onOpen, save, error, disabled, readOnly = false }: ParentRowProps) {
  // A parent that is not on the board (archived): its key and title through the lookup cache (F10).
  const off = useItemById(parent ? null : item.parent_id!, project);
  const shown = parent ?? off.item;
  const name = shown ? `${shown.key} ${shown.title}` : off.failed ? "task lain" : "…";

  return (
    <div className="flex flex-col gap-1">
      <div data-parent-row className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="text-muted">
          <span aria-hidden>↳ </span>Sub-task dari
        </span>
        {parent ? (
          <Link
            href={hrefFor ? hrefFor(parent) : `?item=${encodeURIComponent(parent.key)}`}
            scroll={false}
            onNavigate={
              onOpen &&
              ((e) => {
                e.preventDefault();
                onOpen(parent);
              })
            }
            className="inline-flex min-h-11 min-w-0 items-center font-semibold text-accent-text hover:underline md:min-h-9"
          >
            <span className="truncate">{name}</span>
          </Link>
        ) : (
          <span className="min-w-0 truncate font-semibold text-text">
            {name}
            {shown?.archived_at && <span className="font-normal text-muted"> (arsip)</span>}
          </span>
        )}
        {!readOnly && (
          <Button
            variant="ghost"
            disabled={disabled}
            onClick={() => void save("parent", { parent_id: null }, { parent_id: null })}
            className="ml-auto px-2 text-sm text-muted hover:text-text"
          >
            Lepas dari induk
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export interface MakeSubtaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: Item;
  project: ProjectRef;
  /** The project's board items (the parent must be an active task of this project). */
  items: Map<string, Item>;
  save: Save;
  /** The last save's error for "parent" (the server's answer). */
  error?: string;
  clearError: () => void;
}

/**
 * "Jadikan sub-task dari…": the task picker over the board (a parent is an
 * active task, ruling F5: no archive search). The api's rules are checked
 * first on the picked task, in the api's order; a sheet on phones.
 */
export function MakeSubtaskDialog({ open, onOpenChange, item, project, items, save, error, clearError }: MakeSubtaskDialogProps) {
  const phone = useMediaQuery("(max-width: 767px)");
  const [local, setLocal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const board = useMemo(() => [...items.values()], [items]);
  const exclude = useMemo(() => [item.id], [item.id]);

  const close = (o: boolean) => {
    if (o) return onOpenChange(true);
    if (busy) return;
    setLocal(null);
    clearError();
    onOpenChange(false);
  };

  const pick = async (parent: Item) => {
    if (busy) return;
    if (error) clearError();
    let refused: string | null = null;
    if (parent.id === item.id) refused = PARENT_SELF;
    else if (parent.parent_id) refused = PARENT_IS_SUBTASK;
    else if (board.some((it) => it.parent_id === item.id)) refused = ITEM_HAS_SUBTASKS;
    setLocal(refused);
    if (refused) return;
    if (parent.id === item.parent_id) return close(false);
    setBusy(true);
    const ok = await save("parent", { parent_id: parent.id }, { parent_id: parent.id });
    setBusy(false);
    if (ok) {
      setLocal(null);
      clearError();
      onOpenChange(false);
    }
  };

  const shownError = local ?? error;
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title="Jadikan sub-task"
      description={`Pilih task induk untuk ${item.key}.`}
      variant={phone ? "sheet" : "modal"}
      className={phone ? "gap-4 p-4 max-md:pb-[calc(1rem+var(--sysbar-h,0px))]" : undefined}
    >
      <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3">
        <TaskPicker
          projectId={project.id}
          projectKey={project.key}
          items={board}
          exclude={exclude}
          onPick={(p) => void pick(p)}
          label="Task induk"
          placeholder={`Kode atau judul, misalnya ${project.key}-12 atau 12`}
          busy={busy}
          autoFocus={!phone}
        />
        {shownError && (
          <p role="alert" className="text-sm font-semibold text-danger">
            {shownError}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => close(false)}>
            Batal
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
