import * as Y from "yjs";
import type { Json, Member } from "@/lib/types";
import { MAX_PAGE_DEPTH, PAGE_FIELD } from "./pageGuard";

/** A node of a page, from Yjs or from the stored JSON. */
interface Node {
  type: string;
  attrs: Record<string, unknown>;
  text?: string;
  kids: () => Node[];
}

/**
 * The page as plain text, from this browser's own document: what someone can still save when the server does not
 * take it any more. It must work in every state, so it reads the document itself, with or without an editor.
 */
export function copyAsText(doc: Y.Doc, members: ReadonlyMap<string, Member> = new Map()): string {
  return render(doc.getXmlFragment(PAGE_FIELD).toArray().flatMap(fromYjs), members);
}

/** The same from stored content (GET /api/pages/{id}, a revision). */
export function pageText(content: Json | null, members: ReadonlyMap<string, Member> = new Map()): string {
  return render(fromJson(content).kids(), members);
}

function fromYjs(v: unknown): Node[] {
  if (v instanceof Y.XmlText) {
    return (v.toDelta() as { insert?: unknown }[]).flatMap(({ insert }) => (typeof insert === "string" ? [text(insert)] : fromYjs(insert)));
  }
  if (!(v instanceof Y.XmlElement)) return [];
  return [{ type: v.nodeName, attrs: v.getAttributes(), kids: () => v.toArray().flatMap(fromYjs) }];
}

function fromJson(v: unknown): Node {
  const n = (typeof v === "object" && v !== null ? v : {}) as { type?: unknown; text?: unknown; attrs?: unknown; content?: unknown };
  if (typeof n.text === "string") return text(n.text);
  const kids = Array.isArray(n.content) ? n.content : [];
  return { type: typeof n.type === "string" ? n.type : "", attrs: (n.attrs ?? {}) as Record<string, unknown>, kids: () => kids.map(fromJson) };
}

const text = (s: string): Node => ({ type: "text", attrs: {}, text: s, kids: () => [] });
const INLINE = new Set(["text", "mention", "hardBreak"]);
// Attribute values come from the shared document: anything at all, also objects that String() and Number() throw on.
const memberId = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
const startAt = (v: unknown) => (typeof v === "number" && v) || 1;

function render(nodes: Node[], members: ReadonlyMap<string, Member>): string {
  const out: string[] = [];
  const inline = (n: Node) =>
    n.type === "hardBreak" ? "\n" : n.type === "mention" ? `@${members.get(memberId(n.attrs.id))?.name ?? "Anggota tidak dikenal"}` : (n.text ?? "");
  /** `lead` stands before the first line, `rest` (its width, or a quote's mark) before the others. */
  const blocks = (list: Node[], lead: string, rest: string, depth: number) => {
    let first = lead;
    let line: string | null = null;
    const flush = () => {
      if (line === null) return;
      for (const l of line.split("\n")) {
        out.push((first + l).trimEnd());
        first = rest;
      }
      line = null;
    };
    const below = (n: Node, a: string, b: string) => {
      if (depth < 2 * MAX_PAGE_DEPTH) blocks(n.kids(), a, b, depth + 1);
    };
    for (const n of list) {
      if (INLINE.has(n.type)) {
        line = (line ?? "") + inline(n);
        continue;
      }
      flush();
      const kids = n.type === "orderedList" || n.type === "bulletList" || n.type === "taskList" ? n.kids() : null;
      if (kids) {
        kids.forEach((k, i) => {
          const mark = n.type === "orderedList" ? `${startAt(n.attrs.start) + i}. ` : n.type === "taskList" ? (k.attrs.checked === true ? "[x] " : "[ ] ") : "- ";
          below(k, first + mark, rest + " ".repeat(mark.length));
          first = rest;
        });
      } else if (n.type === "blockquote") below(n, `${first}> `, `${rest}> `);
      else if (n.type === "horizontalRule") out.push(`${first}---`);
      else if (n.kids().length === 0) out.push(first.trimEnd());
      else below(n, first, rest);
      first = rest;
    }
    flush();
  };
  blocks(nodes, "", "", 1);
  return out.join("\n").trimEnd();
}
