"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { apiFetch } from "@/lib/api";
import { parseParentKey } from "@/lib/subtasks";
import type { Item } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import type { FieldName } from "./useItemPatch";

type Save = (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;

// invalid_parent cases (items/subtasks.go), checked here first so the common cases need no round trip. The
// wording of PARENT_IS_SUBTASK is the UI Designer's (it names the chosen task); the others match the api.
export const PARENT_SELF = "Task tidak bisa menjadi induk dirinya sendiri.";
export const PARENT_IS_SUBTASK = "Task itu sudah sub-task, jadi tidak bisa menjadi induk.";
export const ITEM_HAS_SUBTASKS = "Task yang punya sub-task tidak bisa dijadikan sub-task.";
export const PARENT_NOT_FOUND = "Task tidak ditemukan.";

/** A parent that is not on the board (archived): its key and title, from GET /api/items/{id}. */
function useOffBoardParent(parentId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["item-parent", parentId],
    queryFn: async () => (await apiFetch<{ item: Item }>(`/api/items/${encodeURIComponent(parentId)}`)).item,
    enabled,
    staleTime: 60_000,
  });
}

export interface ParentRowProps {
  item: Item;
  /** The parent when it is on the board. */
  parent: Item | undefined;
  hrefFor?: (it: Item) => string;
  onOpen?: (it: Item) => void;
  save: Save;
  error?: string;
  disabled: boolean;
}

/** "↳ Sub-task dari BIL-140 Judul induk" (a link) + "Lepas dari induk", under the title of a sub-task. */
export function ParentRow({ item, parent, hrefFor, onOpen, save, error, disabled }: ParentRowProps) {
  const parentId = item.parent_id!;
  const off = useOffBoardParent(parentId, !parent);
  const shown = parent ?? off.data;
  const name = shown ? `${shown.key} ${shown.title}` : off.isError ? "task lain" : "…";

  return (
    <div className="flex flex-col gap-1">
      <div data-parent-row className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-sm">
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
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => void save("parent", { parent_id: null }, { parent_id: null })}
          className="ml-auto px-2 text-sm text-muted hover:text-text"
        >
          Lepas dari induk
        </Button>
      </div>
      {error && (
        <p role="alert" className="px-2 text-xs font-semibold text-danger">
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
  projectKey: string;
  /** The project's board items (the parent must be an active task of this project). */
  items: Map<string, Item>;
  save: Save;
  /** The last save's error for "parent" (the server's answer). */
  error?: string;
  clearError: () => void;
}

/**
 * "Jadikan sub-task dari…": until the task picker (T28) lands, a key input.
 * The parent must be on the board; the api's rules are checked here first.
 */
export function MakeSubtaskDialog({ open, onOpenChange, item, projectKey, items, save, error, clearError }: MakeSubtaskDialogProps) {
  const [text, setText] = useState("");
  const [local, setLocal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const close = (o: boolean) => {
    if (o) return onOpenChange(true);
    setText("");
    setLocal(null);
    clearError();
    onOpenChange(false);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const key = parseParentKey(text, projectKey);
    const parent = key ? [...items.values()].find((it) => it.key === key) : undefined;
    let refused: string | null = null;
    if (!parent) refused = PARENT_NOT_FOUND;
    else if (parent.id === item.id) refused = PARENT_SELF;
    else if (parent.parent_id) refused = PARENT_IS_SUBTASK;
    else if ([...items.values()].some((it) => it.parent_id === item.id)) refused = ITEM_HAS_SUBTASKS;
    if (refused || !parent) {
      setLocal(refused);
      return;
    }
    setLocal(null);
    if (parent.id === item.parent_id) return close(false);
    setBusy(true);
    const ok = await save("parent", { parent_id: parent.id }, { parent_id: parent.id });
    setBusy(false);
    if (ok) close(false);
  };

  return (
    <Dialog open={open} onOpenChange={close} title="Jadikan sub-task" description={`Ketik kode task induk untuk ${item.key}.`}>
      <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-4">
        <Input
          label="Kode task induk"
          value={text}
          autoFocus
          autoComplete="off"
          placeholder={`${projectKey}-1`}
          hint={`Contoh: ${projectKey}-12 atau 12.`}
          error={local ?? error}
          onChange={(e) => {
            setText(e.target.value);
            setLocal(null);
            if (error) clearError();
          }}
        />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => close(false)}>
            Batal
          </Button>
          <Button type="submit" loading={busy} disabled={!text.trim()}>
            Jadikan sub-task
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
