// The history of a page (spec §5.6.9 "Riwayat"): how a revision is named, and a page's content as plain text.

import type { Json, Member } from "./types";
import { formatDayMonth, todayWIB, weekdayOf } from "./wib";

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "Sel 15 Des, 14.00" in WIB; with the year when it is not this one (the last revision of a page is kept for good). */
export function revisionTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const day = todayWIB(t);
  const year = day.slice(0, 4);
  return `${weekdayOf(day)} ${formatDayMonth(day)}${year === todayWIB(now).slice(0, 4) ? "" : ` ${year}`}, ${clock.format(t).replace(":", ".")}`;
}

/** "Sel 15 Des, 14.00 · Budi, Sari": the names the api gives, so someone who left the team keeps theirs. */
export function revisionLabel(r: { created_at: string; editors: { name: string }[] }, now: number): string {
  return [revisionTime(r.created_at, now), r.editors.map((e) => e.name).join(", ")].filter(Boolean).join(" · ");
}

// --- content as text

/** The same limits and names as components/pages/pageSchema.ts, which brings the whole editor along. */
const MAX_DEPTH = 64;
const UNKNOWN_MEMBER = "Anggota tidak dikenal";

interface Raw {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown> | null;
  content?: unknown;
}

/**
 * A page's content (ProseMirror JSON) as text to paste elsewhere: a blank line between blocks, lists with their
 * "-", "1." or "[x]", mentions by the member's current name. Content that does not fit gives the text it has.
 */
export function pageText(content: Json | null, members: ReadonlyMap<string, Member>): string {
  const asNode = (v: unknown): Raw | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : null);

  const blocks = (v: unknown, depth: number): string[] => {
    const n = asNode(v);
    if (!n || depth > MAX_DEPTH || !Array.isArray(n.content)) return [];
    const list = n.type === "bulletList" || n.type === "orderedList" || n.type === "taskList";
    const out: string[] = [];
    let line = "";
    const flush = () => {
      const text = n.type === "codeBlock" ? line.trimEnd() : line.trim();
      if (text) out.push(text);
      line = "";
    };
    let number = n.type === "orderedList" && Number.isInteger(n.attrs?.start) ? (n.attrs!.start as number) : 1;
    for (const k of n.content) {
      const kid = asNode(k);
      if (kid?.type === "text") line += typeof kid.text === "string" ? kid.text : "";
      else if (kid?.type === "hardBreak") line += "\n";
      else if (kid?.type === "mention") line += `@${members.get(String(kid.attrs?.id).toLowerCase())?.name ?? UNKNOWN_MEMBER}`;
      else {
        flush();
        const inner = blocks(kid, depth + 1);
        if (!list) {
          out.push(...inner);
          continue;
        }
        const mark = n.type === "bulletList" ? "-" : n.type === "orderedList" ? `${number++}.` : kid?.attrs?.checked === true ? "[x]" : "[ ]";
        if (inner.length > 0) out.push(`${mark} ${inner.join("\n").replace(/\n/g, "\n  ")}`);
      }
    }
    flush();
    return list && out.length > 0 ? [out.join("\n")] : out;
  };
  return blocks(content, 1).join("\n\n");
}
