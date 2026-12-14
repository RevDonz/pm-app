import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import type { Json } from "@/lib/types";
import { PAGE_FIELD } from "./pageGuard";

interface Raw {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown> | null;
  marks?: Raw[];
  content?: unknown;
}
const obj = (v: unknown): Raw => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : {});

/**
 * Is the page that the api returns the one in this document? Compares text, blocks, marks and the attributes
 * the schema knows; what the Go normaliser drops or fills in (a mention's label, empty lists of content, runs of
 * text cut differently) makes no difference. In doubt no: the answer decides about the word "Tersimpan".
 */
export function sameContent(document: Y.Doc, stored: Json | null): boolean {
  try {
    return canonical(stored) === canonical(yDocToProsemirrorJSON(document, PAGE_FIELD));
  } catch {
    return false;
  }
}

/** Only what is not the default, in a fixed order. */
function attributes(n: Raw): string {
  const a = n.attrs ?? {};
  const said: unknown[] = [];
  if (n.type === "heading") said.push(a.level ?? 1);
  if (n.type === "orderedList") said.push(a.start ?? 1);
  if (n.type === "codeBlock") said.push(a.language ?? null);
  if (n.type === "taskItem") said.push(a.checked === true);
  if (n.type === "mention") said.push(a.id ?? null);
  if (n.type === "link") said.push(a.href ?? null);
  return JSON.stringify([n.type, ...said]);
}

function canonical(root: unknown): string {
  const out: string[] = [];
  const walk = (v: unknown) => {
    const n = obj(v);
    out.push(attributes(n), "{");
    let marks = "";
    for (const k of Array.isArray(n.content) ? n.content : []) {
      const kid = obj(k);
      if (kid.type !== "text") {
        marks = "";
        walk(kid);
        continue;
      }
      const now = `T${(kid.marks ?? []).map(attributes).sort().join()}:`;
      if (now !== marks) out.push((marks = now)); // neighbouring runs with the same marks are one
      out.push(JSON.stringify(kid.text).slice(1, -1));
    }
    out.push("}");
  };
  walk(root);
  const s = out.join("");
  return s === '["doc"]{}' || root === null ? "" : s;
}
