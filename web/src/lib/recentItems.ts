// "Terakhir dibuka" of the palette (spec §5.11): per user and per device, the
// keys of the last tasks opened, never their titles. A title is fetched again
// through lookup each time the palette opens, so a task the user can no
// longer see (removed from a private project) simply drops out.

import { fetchLookup, isItemKey, type LookupResult, type ProjectRef } from "./search";
import type { ItemFull } from "./types";

export const RECENT_MAX = 5;

const PREFIX = "pm-recent:";
export const recentStorageKey = (userId: string) => `${PREFIX}${userId}`;

/** Forgets every user's recent keys on this device (logout, the login page). */
export function clearAllRecent(): void {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  } catch {
    /* storage disabled */
  }
}

function read(userId: string): string[] {
  try {
    const raw = localStorage.getItem(recentStorageKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const v of parsed) {
      if (typeof v !== "string" || !isItemKey(v)) continue;
      const k = v.toUpperCase();
      if (!out.includes(k)) out.push(k);
    }
    return out.slice(0, RECENT_MAX);
  } catch {
    return []; // storage disabled or unreadable
  }
}

/** The stored keys, newest first (at most RECENT_MAX). */
export function recentKeys(userId: string): string[] {
  return read(userId);
}

/** Records that `key` was opened: it moves to the front; the list keeps RECENT_MAX keys. */
export function pushRecent(userId: string, key: string): void {
  if (!isItemKey(key)) return;
  const k = key.toUpperCase();
  const next = [k, ...read(userId).filter((x) => x !== k)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(recentStorageKey(userId), JSON.stringify(next));
  } catch {
    /* storage full or disabled: the list is a convenience */
  }
}

export interface RecentEntry {
  key: string;
  item: ItemFull;
  project: ProjectRef;
}

/**
 * Looks every key up (in parallel) and keeps the ones that resolve, in order.
 * A 404 (deleted, or no longer visible) is dropped; so is any other failure,
 * since without the lookup there is no title to show.
 */
export async function resolveRecent(keys: string[], lookup: (key: string) => Promise<LookupResult> = (k) => fetchLookup(k)): Promise<RecentEntry[]> {
  const settled = await Promise.allSettled(keys.map((k) => lookup(k)));
  const out: RecentEntry[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") out.push({ key: keys[i], item: r.value.item, project: r.value.project });
  });
  return out;
}
