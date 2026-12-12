import * as Y from "yjs";
import { isMark, markName, markValueFits, MAX_DEPTH, ruleOf } from "./schema.js";

type Json = { type: string; attrs?: Record<string, unknown>; text?: string; marks?: unknown[]; content?: Json[] };

/**
 * The page as ProseMirror JSON for Go (what `yDocToProsemirrorJSON` gives for a
 * page that fits the schema), and how many objects it has. Unlike that function
 * it answers for every document: one hostile value must not make every later
 * save of a page fail. It sends only what Go keeps: known attributes with a
 * plain value, text, known marks. An unknown node keeps its name and children,
 * so Go turns it into a paragraph with its text.
 */
export function pageContent(doc: Y.Doc, field = "default"): { content: Json; nodes: number } {
  let nodes = 1;

  const textRuns = (text: Y.XmlText): Json[] => {
    const out: Json[] = [];
    for (const run of text.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
      if (typeof run.insert !== "string" || run.insert === "") continue;
      const marks: unknown[] = [];
      for (const [attribute, value] of Object.entries(run.attributes ?? {})) {
        const type = markName(attribute);
        if (!isMark(type) || !markValueFits(type, value)) continue;
        marks.push(type === "link" ? { type, attrs: { href: (value as { href: string }).href } } : { type });
      }
      nodes += 1;
      out.push({ type: "text", text: run.insert, ...(marks.length > 0 ? { marks } : {}) });
    }
    return out;
  };

  const children = (type: Y.XmlFragment, depth: number): Json[] => {
    const out: Json[] = [];
    for (const child of type.toArray() as unknown[]) {
      if (child instanceof Y.XmlText) out.push(...textRuns(child));
      else if (child instanceof Y.XmlElement) out.push(element(child, depth));
      // Nothing else is ever written by an editor; the repair has removed it.
    }
    return out;
  };

  const element = (el: Y.XmlElement, depth: number): Json => {
    nodes += 1;
    const node: Json = { type: el.nodeName };
    const attrs: Record<string, unknown> = {};
    for (const [name, want] of Object.entries(ruleOf(el.nodeName)?.attrs ?? {})) {
      const value: unknown = el.getAttribute(name);
      if (typeof value === want) attrs[name] = value;
    }
    if (Object.keys(attrs).length > 0) node.attrs = attrs;
    // The repair keeps documents within Go's depth; this only makes sure a page
    // that slipped through is still saved.
    const content: Json[] = depth + 1 < MAX_DEPTH ? children(el, depth + 1) : flatText(el);
    if (content.length > 0) node.content = content;
    return node;
  };

  const flatText = (el: Y.XmlElement): Json[] => {
    const text = textOf(el);
    if (text === "") return [];
    nodes += 1;
    return [{ type: "text", text }];
  };

  const root = doc.getXmlFragment(field);
  const content: Json[] = [];
  let line: Json[] | null = null;
  for (const child of root.toArray() as unknown[]) {
    if (child instanceof Y.XmlText) {
      // Text at the root (repaired elsewhere): Go would drop it, so it goes in a paragraph.
      const runs = textRuns(child);
      if (runs.length === 0) continue;
      if (!line) {
        nodes += 1;
        content.push({ type: "paragraph", content: (line = []) });
      }
      line.push(...runs);
    } else {
      line = null;
      if (child instanceof Y.XmlElement) content.push(element(child, 2));
    }
  }
  return { content: { type: "doc", content }, nodes };
}

/** All text below a type, in order, without separators. */
export function textOf(type: unknown): string {
  let out = "";
  const stack: unknown[] = [type];
  while (stack.length > 0) {
    const t = stack.pop();
    if (typeof t === "string") out += t;
    else if (t instanceof Y.Text) {
      for (const run of (t.toDelta() as Array<{ insert: unknown }>).reverse()) stack.push(run.insert);
    } else if (t instanceof Y.XmlFragment) stack.push(...(t.toArray() as unknown[]).reverse());
  }
  return out;
}

