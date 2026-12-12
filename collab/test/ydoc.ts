import { Schema } from "prosemirror-model";
import * as Y from "yjs";
import { pageContent } from "../src/content.js";
import { PageRepair, type RepairResult } from "../src/repair.js";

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
export const json = (doc: Y.Doc) => pageContent(doc).content;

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

/** What server.ts does with a page: apply, repair in the same turn, hand out both as one update. */
export class Room {
  readonly repair: PageRepair;
  readonly total: RepairResult = { fixed: 0, moved: 0, rescued: 0, bytes: 0 };
  constructor(readonly doc: Y.Doc) {
    this.repair = new PageRepair(doc);
  }
  load(): this {
    this.add(this.repair.load("load"));
    return this;
  }
  /** Returns the broadcast, or null when the update was refused. */
  apply(update: Uint8Array): Uint8Array | null {
    const all = this.repair.prepare(Y.decodeUpdate(update));
    if (!all) return null;
    const out: Uint8Array[] = [];
    const collect = (u: Uint8Array) => out.push(u);
    this.doc.on("update", collect);
    for (const part of this.repair.parts(update, all)) {
      const prepared = this.repair.prepare(Y.decodeUpdate(part))!;
      const transactions: Y.Transaction[] = [];
      const note = (t: Y.Transaction) => transactions.push(t);
      this.doc.on("afterTransaction", note);
      Y.applyUpdate(this.doc, part, "client");
      this.doc.off("afterTransaction", note);
      this.add(this.repair.after(prepared, transactions));
    }
    this.doc.off("update", collect);
    return out.length > 0 ? Y.mergeUpdates(out) : new Uint8Array([0, 0]);
  }
  private add(r: RepairResult): void {
    for (const k of ["fixed", "moved", "rescued", "bytes"] as const) this.total[k] += r[k];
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

/** What the web does to protect a browser, after every remote change (T21): nodes past level 64 are cut off, for everyone. */
export function prune(doc: Y.Doc): void {
  const cut = (t: Y.XmlFragment, depth: number) => {
    for (let i = t.length - 1; i >= 0; i--) {
      const k: unknown = t.get(i);
      if (!(k instanceof Y.XmlElement)) continue;
      if (depth >= 64) t.delete(i, 1);
      else cut(k, depth + 1);
    }
  };
  doc.transact(() => cut(page(doc), 1), "prune");
}

/** The last paragraph inside the first block. */
export function innermost(doc: Y.Doc): Y.XmlElement {
  let e = page(doc).get(0) as Y.XmlElement;
  while (e.nodeName !== "paragraph") e = e.get(e.length - 1) as Y.XmlElement;
  return e;
}
