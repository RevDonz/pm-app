// A task's requesters ("pemohon"): up to 10, unique by email, saved as one whole list (PATCH {requesters}).
// The first one is also item.requester, which older readers (cards, filters) keep using.

import type { Item, Requester, RequesterEntry } from "./types";

export const MAX_REQUESTERS = 10;
export const MSG_MAX_REQUESTERS = "Maksimal 10 pemohon.";
/** An intake request keeps one requester. */
export const MSG_INTAKE_SINGLE = "Permintaan masuk hanya punya satu pemohon.";
export const MSG_DUPLICATE_REQUESTER = "Email pemohon tidak boleh sama.";
/** The api's requester_required message: the last requester of a task that awaits confirmation stays. */
export const MSG_REQUESTER_REQUIRED = "Task ini perlu email pemohon. Isi email pemohon dulu.";

export interface RequesterInput {
  name: string;
  email: string;
}

export type ListChange = { ok: true; list: RequesterInput[] } | { ok: false; error: string };

const key = (email: string) => email.trim().toLowerCase();

/** The list as a PATCH body wants it. */
export function toInputs(entries: readonly { name: string; email: string }[]): RequesterInput[] {
  return entries.map((e) => ({ name: e.name, email: e.email }));
}

/** Whether `email` is already in the list (case ignored). */
export function hasRequesterEmail(list: readonly { email: string }[], email: string): boolean {
  const k = key(email);
  return list.some((e) => key(e.email) === k);
}

/** Appends a requester: refused at 10 and for an address already there. A blank name becomes the email's local part. */
export function addRequester(list: readonly RequesterInput[], entry: RequesterInput): ListChange {
  if (hasRequesterEmail(list, entry.email)) return { ok: false, error: MSG_DUPLICATE_REQUESTER };
  if (list.length >= MAX_REQUESTERS) return { ok: false, error: MSG_MAX_REQUESTERS };
  const email = key(entry.email);
  return { ok: true, list: [...list, { name: entry.name.trim() || email.split("@")[0], email }] };
}

/** Removes one requester; the last one stays while the task awaits confirmation. */
export function removeRequester(list: readonly RequesterInput[], email: string, opts: { awaiting: boolean }): ListChange {
  const k = key(email);
  const next = list.filter((e) => key(e.email) !== k);
  if (next.length === list.length) return { ok: true, list: [...list] };
  if (next.length === 0 && opts.awaiting) return { ok: false, error: MSG_REQUESTER_REQUIRED };
  return { ok: true, list: next };
}

/** The requesters of an item as a list; a task that predates the list gets an empty one. */
export function requestersOf(item: Pick<Item, "requesters">): RequesterEntry[] {
  return item.requesters ?? [];
}

/** What the store shows until the server answers: kept entries keep their status, new ones start unconfirmed. */
export function optimisticRequesters(item: Pick<Item, "requester" | "requesters">, list: readonly RequesterInput[]): { requester: Requester | null; requesters: RequesterEntry[] } {
  const have = new Map(requestersOf(item).map((e) => [key(e.email), e]));
  const requesters: RequesterEntry[] = list.map((w) => {
    const old = have.get(key(w.email));
    return { name: w.name, email: w.email, confirmed: old?.confirmed ?? false, last_email: old?.last_email ?? null, ...(old?.needs_link ? { needs_link: true } : {}) };
  });
  const first = requesters[0];
  const r = item.requester;
  const requester: Requester | null = first ? { name: first.name, email: first.email, confirmation: r?.confirmation ?? null, last_email: first.last_email } : null;
  return { requester, requesters };
}

/** "Sari" or "Sari +2": the first requester and how many more there are. */
export function requesterLabel(item: Pick<Item, "requester" | "requesters">): string {
  const first = item.requester?.name || item.requester?.email || "";
  const more = requestersOf(item).length - 1;
  return more > 0 ? `${first} +${more}` : first;
}

/** "2 dari 3 pemohon sudah mengonfirmasi"; null for a single requester. */
export function progressText(confirmed: number, total: number): string | null {
  return total > 1 ? `${confirmed} dari ${total} pemohon sudah mengonfirmasi` : null;
}

/** Names of those who have not confirmed yet. */
export function waitingNames(entries: readonly RequesterEntry[]): string[] {
  return entries.filter((e) => !e.confirmed).map((e) => e.name || e.email);
}

/** "Email konfirmasi dikirim ke 3 pemohon" for several recipients; null for one. */
export function sentToText(count: number): string | null {
  return count > 1 ? `Email konfirmasi dikirim ke ${count} pemohon` : null;
}
