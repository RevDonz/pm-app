import { Schema } from "@tiptap/pm/model";
import * as Y from "yjs";
import { pageContent } from "../src/content.js";
import { inspectUpdate } from "../src/gate.js";
import { applyAndFill, normalizePage } from "../src/repair.js";

/** The editor's schema (TipTap's content expressions for the nodes of pageSchema.ts). */
export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { content: "inline*", group: "block" },
    heading: { content: "inline*", group: "block", attrs: { level: { default: 1 } } },
    codeBlock: { content: "text*", marks: "", group: "block", attrs: { language: { default: null } } },
    blockquote: { content: "block+", group: "block" },
    bulletList: { content: "listItem+", group: "block" },
    orderedList: { content: "listItem+", group: "block", attrs: { start: { default: 1 } } },
    listItem: { content: "paragraph block*" },
    taskList: { content: "taskItem+", group: "block" },
    taskItem: { content: "paragraph block*", attrs: { checked: { default: false } } },
    horizontalRule: { group: "block" },
    hardBreak: { inline: true, group: "inline" },
    mention: { inline: true, group: "inline", attrs: { id: { default: null } } },
    text: { group: "inline" },
  },
  marks: { link: { attrs: { href: { default: null } } }, bold: {}, code: {}, italic: {}, strike: {} },
});

export type Kid = Y.XmlElement | Y.XmlText | Y.AbstractType<unknown>;
export function el(name: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]): Y.XmlElement {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string);
  if (kids.length > 0) e.insert(0, kids as Y.XmlElement[]);
  return e;
}
export function txt(s: string, marks: Record<string, unknown> = {}): Y.XmlText {
  const t = new Y.XmlText();
  t.insert(0, s, marks);
  return t;
}
export const p = (...kids: unknown[]): Y.XmlElement => el("paragraph", {}, ...kids);
export const page = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment("default");
export function docOf(...kids: unknown[]): Y.Doc {
  const doc = new Y.Doc();
  page(doc).insert(0, kids as Y.XmlElement[]);
  return doc;
}
export function copyOf(doc: Y.Doc): Y.Doc {
  const c = new Y.Doc();
  Y.applyUpdate(c, Y.encodeStateAsUpdate(doc));
  return c;
}
export const json = (doc: Y.Doc) => pageContent(doc);

/** Every visible character below the page, whatever holds it. */
export function chars(doc: Y.Doc): string {
  let out = "";
  const walk = (t: unknown): void => {
    if (t instanceof Y.Text) {
      for (const run of t.toDelta() as Array<{ insert: unknown }>) typeof run.insert === "string" ? (out += run.insert) : walk(run.insert);
    } else if (t instanceof Y.XmlFragment) (t.toArray() as unknown[]).forEach(walk);
    else if (typeof t === "string") out += t;
  };
  walk(page(doc));
  return out;
}
/** A text's characters (XmlText.toString gives markup). */
export const str = (t: Y.XmlText): string => (t.toDelta() as Array<{ insert: unknown }>).map((r) => (typeof r.insert === "string" ? r.insert : "")).join("");
export const sorted = (s: string): string => [...s].sort().join("");

/** Null when the editor and Go accept the document as it is; else what is wrong. */
export function misfit(doc: Y.Doc): string | null {
  const walk = (t: Y.XmlFragment, depth: number): string | null => {
    for (const k of t.toArray() as unknown[]) {
      if (k instanceof Y.XmlText) {
        if (t === page(doc)) return "text at the root";
        for (const run of k.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
          if (typeof run.insert !== "string") return "embed";
          const names = Object.keys(run.attributes ?? {}).map((a) => a.replace(/--.{8}$/, ""));
          if (new Set(names).size !== names.length) return "a mark twice";
          if (names.some((n) => !schema.marks[n])) return "unknown mark";
        }
        if (depth + 1 > 64) return "too deep";
      } else if (k instanceof Y.XmlElement) {
        if (depth + 1 > 64) return "too deep";
        if (!schema.nodes[k.nodeName] || k.nodeName === "text") return `unknown ${k.nodeName}`;
        for (const [n, v] of Object.entries(k.getAttributes() as Record<string, unknown>)) {
          if (v !== null && !["string", "boolean", "number"].includes(typeof v)) return `attribute ${n}`;
        }
        const inner = walk(k, depth + 1);
        if (inner) return inner;
      } else return `not a node: ${String((k as object | null)?.constructor?.name)}`;
    }
    return null;
  };
  const found = walk(page(doc), 1);
  if (found) return found;
  if (page(doc).length === 0) return null; // a page never edited
  try {
    schema.nodeFromJSON(json(doc)).check();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** What server.ts does with a page: the gate, then the update and what it left empty, handed out as one. */
export class Room {
  /** Nodes inserted where something had become empty. */
  filled = 0;
  refused: string[] = [];
  constructor(readonly doc: Y.Doc) {}
  load(): this {
    this.filled += normalizePage(this.doc, "load").filled;
    return this;
  }
  /** Returns the broadcast; null when the update was refused or has to wait. */
  apply(update: Uint8Array): Uint8Array | null {
    const verdict = inspectUpdate(this.doc, Y.decodeUpdate(update));
    if (verdict.kind !== "ok") {
      this.refused.push(verdict.kind === "gap" ? "gap" : verdict.reason);
      return null;
    }
    const out: Uint8Array[] = [];
    const collect = (u: Uint8Array) => out.push(u);
    this.doc.on("update", collect);
    this.filled += applyAndFill(this.doc, update, verdict.created, "client");
    this.doc.off("update", collect);
    return out.length > 0 ? Y.mergeUpdates(out) : new Uint8Array([0, 0]);
  }
}

/** A small seeded generator, so a failing run can be repeated. */
export function random(seed: number): { int(n: number): number; pick<T>(list: readonly T[]): T; chance(p: number): boolean } {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)]!, chance: (q) => next() < q };
}

/** The page's first text, as an editor has it after a click; an empty page gets a paragraph with one. */
export function textIn(doc: Y.Doc): Y.XmlText {
  const root = page(doc);
  if (root.length === 0) doc.transact(() => root.insert(0, [p(new Y.XmlText())]));
  return (root.get(0) as Y.XmlElement).get(0) as Y.XmlText;
}
/** All text of a page; undefined without a document. */
export function pageText(doc: Y.Doc): string;
export function pageText(doc: Y.Doc | null | undefined): string | undefined;
export function pageText(doc: Y.Doc | null | undefined): string | undefined {
  return doc ? chars(doc) : undefined;
}

/** Changes a document in one transaction and returns that change as an update. */
export function edit(doc: Y.Doc, change: (root: Y.XmlFragment) => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const note = (u: Uint8Array) => updates.push(u);
  doc.on("update", note);
  doc.transact(() => change(page(doc)));
  doc.off("update", note);
  return updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
}
