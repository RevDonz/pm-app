"use client";

import { X } from "lucide-react";
import { useState } from "react";
import type { Item, Project } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { FormError } from "@/components/ui/FormError";
import { TaskPicker } from "@/components/item/TaskPicker";
import { NotifyRequester, type DeclinedBefore } from "./DeclineDialog";

/**
 * "Tandai duplikat" (spec §5.5): "Duplikat dari…" picks a task of the board
 * (TaskPicker, active tasks only: the api refuses another target with 422
 * invalid_relation), then the request is declined with a duplicate_of
 * relation to it. Declining emails the requester like Tolak, so the same
 * choice shows with a requester email. `onDuplicate` resolves to an error
 * message or null (the caller closes the dialog).
 */
export function DuplicateDialog({
  item,
  project,
  items,
  declinedBefore,
  checking = false,
  onDuplicate,
  onClose,
}: {
  item: Item;
  project: Pick<Project, "id" | "key">;
  /** The project's board tasks (the store). */
  items: Iterable<Item>;
  declinedBefore: DeclinedBefore;
  /** The decline-again check is still running: Tandai duplikat waits while an email would go out. */
  checking?: boolean;
  /** `target`: the chosen task (its key names it in the snackbar). */
  onDuplicate: (input: { item_id: string; notify_requester?: boolean }, target: Item) => Promise<string | null>;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState<Item | null>(null);
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const hasEmail = !!item.requester?.email;

  const submit = async () => {
    if (busy || !chosen || (checking && hasEmail && notify)) return;
    setBusy(true);
    setError(null);
    const err = await onDuplicate(hasEmail ? { item_id: chosen.id, notify_requester: notify } : { item_id: chosen.id }, chosen);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()} title="Tandai duplikat" description={`${item.key} · ${item.title}`}>
      <div className="mt-4 flex flex-col gap-4">
        {chosen ? (
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-semibold text-text">Duplikat dari…</p>
            <div data-duplicate-of={chosen.key} className="flex min-h-11 items-center gap-2 rounded-control border border-border bg-bg px-3 md:min-h-10">
              <span className="shrink-0 text-xs font-semibold tabular-nums text-muted">{chosen.key}</span>
              <span className="min-w-0 flex-1 truncate text-sm text-text">{chosen.title}</span>
              <button
                type="button"
                aria-label={`Ganti ${chosen.key}`}
                disabled={busy}
                onClick={() => setChosen(null)}
                className="-mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted hover:bg-surface hover:text-text md:size-9"
              >
                <X aria-hidden className="size-4" />
              </button>
            </div>
          </div>
        ) : (
          <div className="flex max-h-72 min-h-0 flex-col">
            <TaskPicker
              projectId={project.id}
              projectKey={project.key}
              items={items}
              exclude={[item.id]}
              onPick={(it) => {
                setChosen(it);
                setError(null);
              }}
              label="Duplikat dari…"
              text={text}
              onTextChange={setText}
              autoFocus
            />
          </div>
        )}
        <NotifyRequester item={item} checked={notify} onChange={setNotify} declinedBefore={declinedBefore} />
        <FormError message={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Batal
          </Button>
          <Button loading={busy} disabled={!chosen || (checking && hasEmail && notify)} onClick={() => void submit()}>
            Tandai duplikat
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
