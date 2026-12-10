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
 * The board's drop interceptor (also used by the list view and "Pindahkan ke…").
 * Decides by the target category and the item's own state:
 *  - to awaiting_confirmation, or to done with a requester email, from anywhere
 *    but awaiting: the "Kirim konfirmasi ke pemohon" dialog;
 *  - to done from awaiting with a requester email: straight to "Tutup tanpa konfirmasi"
 *    (the server would answer 422 confirmation_pending);
 *  - to cancelled with a requester email: the cancel dialog (notify or not);
 *  - a drop in the item's own column (a reorder), and anything else, moves as is.
 * A cancelled dialog (null) cancels the move.
 */
export function dialogDropInterceptor(openDialog: OpenDialog, categoryOf: (item: Item) => StatusCategory | undefined): DropInterceptor {
  return async (item, status) => {
    // A drop inside the item's own column is a plain reorder: never a dialog.
    if (status.id === item.status_id) return {};
    const hasEmail = !!item.requester?.email;
    const awaitingNow = categoryOf(item) === "awaiting_confirmation";
    const to = status.category;

    if (to === "awaiting_confirmation" && !awaitingNow) return openDialog({ kind: "awaiting", item, status });
    if (to === "done" && hasEmail) {
      return openDialog({ kind: awaitingNow ? "close_without_confirmation" : "awaiting", item, status });
    }
    if (to === "cancelled" && hasEmail) return openDialog({ kind: "cancel", item, status });
    return {};
  };
}
