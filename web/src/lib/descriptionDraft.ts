// Unsaved description edits, kept in sessionStorage per item together with the
// description_rev they started from, so a back/forward or a reload does not lose them.

import type { Json } from "./types";

export interface Draft {
  doc: Json;
  /** The description_rev the draft started from. */
  rev: number;
  savedAt: number;
}

const key = (itemId: string) => `pm-draft:desc:${itemId}`;

export function saveDraft(itemId: string, doc: Json, rev: number, now: number = Date.now()): void {
  try {
    sessionStorage.setItem(key(itemId), JSON.stringify({ doc, rev, savedAt: now }));
  } catch {
    // Storage full or blocked: the draft is a convenience, never an error.
  }
}

export function loadDraft(itemId: string): Draft | null {
  try {
    const raw = sessionStorage.getItem(key(itemId));
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Draft> | null;
    if (!d || typeof d !== "object" || d.doc === undefined || d.doc === null || typeof d.rev !== "number" || typeof d.savedAt !== "number") return null;
    return { doc: d.doc, rev: d.rev, savedAt: d.savedAt };
  } catch {
    return null;
  }
}

export function clearDraft(itemId: string): void {
  try {
    sessionStorage.removeItem(key(itemId));
  } catch {
    // ignore
  }
}

// Items whose draft the user just threw away ("Buang" in the panel): the editor
// unmounting right after must not flush its unsaved text back into storage.
const discarded = new Set<string>();

export function discardDraft(itemId: string): void {
  discarded.add(itemId);
  clearDraft(itemId);
}
export function allowDrafts(itemId: string): void {
  discarded.delete(itemId);
}
export function draftsDiscarded(itemId: string): boolean {
  return discarded.has(itemId);
}

export function draftAgeText(savedAt: number, now: number): string {
  const min = Math.floor(Math.max(0, now - savedAt) / 60_000);
  if (min < 1) return "baru saja";
  if (min < 60) return `${min} menit lalu`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} jam lalu`;
  return `${Math.floor(h / 24)} hari lalu`;
}
