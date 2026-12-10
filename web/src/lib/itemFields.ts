// Pure helpers for the item detail panel's fields.

import type { Member } from "./types";

export const TITLE_ERROR = "Judul harus 1–300 karakter";

export type TitleCheck = { ok: true; value: string } | { ok: false; error: string };

/** Mirrors the server (items/validate.go normalizeTitle): trimmed, 1..300 code points. */
export function validateTitle(raw: string): TitleCheck {
  const value = raw.trim();
  const n = Array.from(value).length;
  return n < 1 || n > 300 ? { ok: false, error: TITLE_ERROR } : { ok: true, value };
}

const MAX_NAMES = 3;

/** "Andi, Budi +2 juga membuka task ini", or null when nobody else has the task open. */
export function presenceText(names: string[]): string | null {
  if (names.length === 0) return null;
  const shown = names.slice(0, MAX_NAMES).join(", ");
  const more = names.length - MAX_NAMES;
  return `${shown}${more > 0 ? ` +${more}` : ""} juga membuka task ini`;
}

const MAX_SUGGESTIONS = 6;

export interface MentionItem {
  id: string;
  /** The handle, stored as the mention node's `label` and shown as @handle. */
  label: string;
  name: string;
}

/** Members whose @handle or name contains the query; handle prefix matches first. */
export function suggestMembers(members: Member[], query: string): MentionItem[] {
  const q = query.trim().toLowerCase();
  const rank = (m: Member) => (m.handle.toLowerCase().startsWith(q) ? 0 : m.handle.toLowerCase().includes(q) ? 1 : 2);
  return members
    .filter((m) => !q || m.handle.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, MAX_SUGGESTIONS)
    .map((m) => ({ id: m.id, label: m.handle, name: m.name }));
}

export type DueCheck = { ok: true; value: string | null } | { ok: false };

/**
 * A date input's value for saving: "" clears the due date, a complete
 * YYYY-MM-DD with a plausible year (1900..9999) is a date, anything else
 * (a half-typed year such as 0002-12-25 or 0020-12-25) is ignored.
 */
export function parseDueInput(raw: string): DueCheck {
  if (raw === "") return { ok: true, value: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return { ok: false };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return { ok: false };
  return { ok: true, value: raw };
}
