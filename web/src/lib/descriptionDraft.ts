// Unsaved description edits, kept in sessionStorage per item together with the
// description_rev they started from, so a back/forward or a reload does not lose them.

import type { Json } from "./types";

export interface Draft {
  /** Whose draft it is: a draft left by another user (same tab, new login) is never offered. */
  userId: string;
  doc: Json;
  /** The description_rev the draft started from. */
  rev: number;
  savedAt: number;
}

const PREFIX = "pm-draft:desc:";
const key = (userId: string, itemId: string) => `${PREFIX}${userId}:${itemId}`;

export function saveDraft(itemId: string, userId: string, doc: Json, rev: number, now: number = Date.now()): void {
  try {
    sessionStorage.setItem(key(userId, itemId), JSON.stringify({ userId, doc, rev, savedAt: now }));
  } catch {
    // Storage full or blocked: the draft is a convenience, never an error.
  }
}

export function loadDraft(itemId: string, userId: string): Draft | null {
  try {
    const raw = sessionStorage.getItem(key(userId, itemId));
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Draft> | null;
    if (!d || typeof d !== "object" || d.userId !== userId || typeof d.rev !== "number" || typeof d.savedAt !== "number") return null;
    const doc = d.doc as { type?: unknown } | null | undefined;
    if (!doc || typeof doc !== "object" || doc.type !== "doc") return null;
    return { userId, doc: d.doc as Json, rev: d.rev, savedAt: d.savedAt };
  } catch {
    return null;
  }
}

export function clearDraft(itemId: string, userId: string): void {
  try {
    sessionStorage.removeItem(key(userId, itemId));
  } catch {
    // ignore
  }
}

/** Every draft of every user: on logout and when the login page opens (sessionStorage outlives the session). */
export function clearAllDrafts(): void {
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(PREFIX)) sessionStorage.removeItem(k);
  } catch {
    // ignore
  }
  discarded.clear();
}

// Items whose draft the user just threw away ("Buang" in the panel): the editor
// unmounting right after must not flush its unsaved text back into storage.
const discarded = new Set<string>();

export function discardDraft(itemId: string, userId: string): void {
  discarded.add(itemId);
  clearDraft(itemId, userId);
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
