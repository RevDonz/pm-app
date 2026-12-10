// The description save flow, kept free of React so the 409 handling is testable.

import { ApiError } from "./api";
import type { Item, Json } from "./types";

export interface DescriptionBody {
  description: Json | null;
  expected_version: number;
}

export type SaveResult =
  | { kind: "saved"; item: Item }
  | { kind: "conflict"; item: Item }
  | { kind: "error"; message: string };

export interface SaveInput {
  /** The editor's document; null when it is empty. */
  doc: Json | null;
  /** Item version the editor content was loaded at. */
  expectedVersion: number;
  /** The server's description at that version. */
  loadedDoc: Json | null;
  /** "Timpa": send even though someone else changed it; no silent retry logic needed. */
  overwrite?: boolean;
}

const same = (a: Json | null | undefined, b: Json | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function conflictItem(err: ApiError): Item | null {
  const item = (err.body as { item?: Item } | undefined)?.item;
  return item && typeof item.version === "number" ? item : null;
}

/**
 * PATCH the description with expected_version. A 409 caused by another field
 * (the server's description still equals what the editor loaded) is retried
 * once with the current version, since nothing of the user's text is at risk.
 * A real conflict is returned for the UI to resolve ("Muat versi terbaru" /
 * "Timpa").
 */
export async function saveDescription(send: (body: DescriptionBody) => Promise<Item>, input: SaveInput): Promise<SaveResult> {
  let version = input.expectedVersion;
  for (let attempt = 0; ; attempt++) {
    try {
      return { kind: "saved", item: await send({ description: input.doc, expected_version: version }) };
    } catch (err) {
      if (!(err instanceof ApiError)) return { kind: "error", message: "Gagal menyimpan deskripsi" };
      if (err.status !== 409 || err.code !== "version_conflict") return { kind: "error", message: err.message };
      const current = conflictItem(err);
      if (!current) return { kind: "error", message: err.message };
      if (attempt === 0 && !input.overwrite && same(current.description, input.loadedDoc)) {
        version = current.version;
        continue;
      }
      return { kind: "conflict", item: current };
    }
  }
}

export interface EditorBaseline {
  /** Item version the editor content was loaded at. */
  version: number;
  /** JSON.stringify of the server description at that version. */
  serverDoc: string;
  /** The editor has unsaved edits. */
  dirty: boolean;
}

export type Reconcile = { kind: "none" } | { kind: "bump"; version: number } | { kind: "replace" } | { kind: "notice" };

/**
 * The item in the live state changed under an open editor. Another field
 * changing only bumps the version we send; a changed description replaces the
 * content when there are no local edits, otherwise only a notice is raised.
 */
export function reconcileDescription(base: EditorBaseline, item: Pick<Item, "version" | "description">): Reconcile {
  if (item.version === base.version) return { kind: "none" };
  if (JSON.stringify(item.description ?? null) === base.serverDoc) return { kind: "bump", version: item.version };
  return base.dirty ? { kind: "notice" } : { kind: "replace" };
}

export function conflictText(name: string | null): string {
  return `Deskripsi diubah ${name ?? "orang lain"}.`;
}
