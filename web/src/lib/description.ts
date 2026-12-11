// The description save flow, kept free of React so the 409 handling is testable.

import { ApiError } from "./api";
import type { Item, ItemFull, Json } from "./types";

export interface DescriptionBody {
  description: Json | null;
  /** The description_rev the editor content was loaded at (the server refuses a stale one). */
  expected_description_rev: number;
}

export type SaveResult =
  | { kind: "saved"; item: ItemFull }
  | { kind: "conflict"; item: ItemFull }
  /** The server wants a description write from a newer app: the tab must be reloaded. */
  | { kind: "reload_required"; message: string }
  | { kind: "error"; message: string };

export interface SaveInput {
  /** The editor's document; null when it is empty. */
  doc: Json | null;
  /** description_rev the editor content was loaded at. */
  expectedRev: number;
  /** The server's description at that rev. */
  loadedDoc: Json | null;
  /** "Timpa": send even though someone else changed it; no silent retry logic needed. */
  overwrite?: boolean;
}

const same = (a: Json | null | undefined, b: Json | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function conflictItem(err: ApiError): ItemFull | null {
  const item = (err.body as { item?: ItemFull } | undefined)?.item;
  return item && typeof item.description_rev === "number" ? item : null;
}

/**
 * PATCH the description with expected_description_rev. A 409 whose server
 * description still equals what the editor loaded (changed and changed back)
 * is retried once with the current rev, since nothing of the user's text is at
 * risk. A real conflict is returned for the UI to resolve ("Muat versi
 * terbaru" / "Timpa"); reload_required means this bundle is too old to write.
 */
export async function saveDescription(send: (body: DescriptionBody) => Promise<ItemFull>, input: SaveInput): Promise<SaveResult> {
  let rev = input.expectedRev;
  for (let attempt = 0; ; attempt++) {
    try {
      return { kind: "saved", item: await send({ description: input.doc, expected_description_rev: rev }) };
    } catch (err) {
      if (!(err instanceof ApiError)) return { kind: "error", message: "Gagal menyimpan deskripsi" };
      if (err.status === 409 && err.code === "reload_required") return { kind: "reload_required", message: err.message };
      if (err.status !== 409 || err.code !== "version_conflict") return { kind: "error", message: err.message };
      const current = conflictItem(err);
      if (!current) return { kind: "error", message: err.message };
      if (attempt === 0 && !input.overwrite && same(current.description, input.loadedDoc)) {
        rev = current.description_rev as number;
        continue;
      }
      return { kind: "conflict", item: current };
    }
  }
}

export type Reconcile = { kind: "none" } | { kind: "refetch" } | { kind: "notice" };

/**
 * The live item changed under an open editor that holds the description at
 * `base.rev`. Same (or an older) rev: nothing to do. A newer rev reloads a
 * clean editor from the server, and only raises a notice over unsaved edits.
 * An unknown rev (an event stored before the lean DTO) refetches: the editor
 * compares what comes back.
 */
export function reconcileDescription(base: { rev: number; dirty: boolean }, item: Pick<Item, "description_rev">): Reconcile {
  const rev = item.description_rev;
  if (rev === undefined) return { kind: "refetch" };
  if (rev <= base.rev) return { kind: "none" };
  return base.dirty ? { kind: "notice" } : { kind: "refetch" };
}

export function conflictText(name: string | null): string {
  return `Deskripsi diubah ${name ?? "orang lain"}.`;
}
