import type { DropInterceptor, MoveExtras } from "@/components/board/useMoveItem";
import type { Item, Status, StatusCategory } from "@/lib/types";

export type WorkflowDialogKind = "awaiting" | "close_without_confirmation" | "cancel";

export interface WorkflowDialogRequest {
  kind: WorkflowDialogKind;
  item: Item;
  /** The column the card is being moved to. */
  status: Status;
}

/** Opens the dialog for a request; resolves with what to send along with the move, or null when the user cancelled. */
export type OpenDialog = (req: WorkflowDialogRequest) => Promise<MoveExtras | null>;

/**
 * The dialog a move needs, or null when it goes as is (also asked by the Tabel, which opens no next cell under a dialog).
 * Decides by the target category and the item's own state:
 *  - to awaiting_confirmation, or to done with a requester email, from anywhere
 *    but awaiting: the "Kirim konfirmasi ke pemohon" dialog;
 *  - to done from awaiting with a requester email: straight to "Tutup tanpa konfirmasi"
 *    (the server would answer 422 confirmation_pending);
 *  - to cancelled with a requester email: the cancel dialog (notify or not);
 *  - a drop in the item's own column (a reorder), and anything else, moves as is.
 */
export function workflowDialogFor(item: Item, status: Status, from: StatusCategory | undefined): WorkflowDialogKind | null {
  // A drop inside the item's own column is a plain reorder: never a dialog.
  if (status.id === item.status_id) return null;
  const hasEmail = !!item.requester?.email;
  const awaitingNow = from === "awaiting_confirmation";
  const to = status.category;
  if (to === "awaiting_confirmation" && !awaitingNow) return "awaiting";
  if (to === "done" && hasEmail) return awaitingNow ? "close_without_confirmation" : "awaiting";
  if (to === "cancelled" && hasEmail) return "cancel";
  return null;
}

/**
 * The board's drop interceptor (also used by the list view and "Pindahkan ke…"): opens the dialog
 * workflowDialogFor names. A cancelled dialog (null) cancels the move.
 */
export function dialogDropInterceptor(openDialog: OpenDialog, categoryOf: (item: Item) => StatusCategory | undefined): DropInterceptor {
  return async (item, status) => {
    const kind = workflowDialogFor(item, status, categoryOf(item));
    return kind ? openDialog({ kind, item, status }) : {};
  };
}
