import type { ItemType, Priority } from "./types";

export interface QuickAddResult {
  title: string;
  type?: ItemType;
  assigneeIds: string[];
  priority?: Priority;
  requesterEmail?: string;
  error?: "invalid_requester_email";
}

const TYPES: Record<string, ItemType> = { "!bug": "bug", "!fitur": "feature", "!task": "task" };
const PRIORITIES: Record<string, Priority> = {
  "#rendah": "low",
  "#sedang": "medium",
  "#tinggi": "high",
  "#mendesak": "urgent",
};
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Parses the quick-add line: `!bug` `!fitur` `!task`, `@handle` (members only,
 * case-insensitive), `#rendah` `#sedang` `#tinggi` `#mendesak` and
 * `req:<email>` (spaces after the colon allowed). Recognised tokens leave the
 * title; anything else, including an unknown @handle, stays in it.
 */
export function parseQuickAdd(input: string, ctx: { members: { id: string; handle: string }[] }): QuickAddResult {
  const out: QuickAddResult = { title: "", assigneeIds: [] };
  let text = input;

  // `req:` first: its value contains an "@" that must not be read as a handle.
  text = text.replace(/(^|\s)req:\s*(\S*)/gi, (_m, lead: string, raw: string) => {
    const email = raw.trim().toLowerCase();
    if (EMAIL.test(email)) {
      out.requesterEmail = email;
      delete out.error;
    } else {
      delete out.requesterEmail;
      out.error = "invalid_requester_email";
    }
    return lead;
  });

  const byHandle = new Map(ctx.members.map((m) => [m.handle.toLowerCase(), m.id]));
  const words: string[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const key = word.toLowerCase();
    if (TYPES[key]) {
      out.type = TYPES[key];
    } else if (PRIORITIES[key]) {
      out.priority = PRIORITIES[key];
    } else if (key.startsWith("@") && byHandle.has(key.slice(1))) {
      const id = byHandle.get(key.slice(1))!;
      if (!out.assigneeIds.includes(id)) out.assigneeIds.push(id);
    } else {
      words.push(word);
    }
  }
  out.title = words.join(" ");
  return out;
}
