import { createHash } from "node:crypto";
import * as Y from "yjs";
import { hasRoom, isMark, isPlain, markValueFits, mayHold, ruleOf, TEXT } from "./schema.js";

/**
 * Keeps a page within the schema. An editor stops working on a page that does not
 * fit, and only collab can mend it: browsers mending at the same time would each
 * add their own copy.
 *
 * - `fillEmpty`, after every update: what simultaneous edits by honest people can
 *   break is that something has become empty (two people each delete the other
 *   paragraph). It only inserts empty nodes, so no text can get lost or double and
 *   undo in the browsers goes on working. Everything else the gate has refused.
 * - `normalizePage`, when a page is loaded: nodes of a newer version (after a
 *   rollback) become paragraphs with their text.
 *
 * The client id of a repair is a hash of what it repairs, so two collab
 * processes, or one before and after a restart, make the same nodes and Yjs
 * merges them into one.
 */

/** Part of every hash: change it with any rule below, or two versions make different nodes with the same ids. */
const RULES = "pm-page-4";
/** Live repairs: a local change that Hocuspocus stores and broadcasts, with no author. */
export const REPAIR_ORIGIN = Object.freeze({ source: "local" as const, context: {}, repair: true });
/** What one repair adds to the encoded page at most (an item with its paragraph and its text takes 49 bytes). */
export const FILL_BYTES = 52;
/** A stored page that nests deeper is not opened: Yjs overflows the stack when it deletes such a tree. */
export const HARD_DEPTH = 256;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Yjs types are invariant in their event type
type AnyType = Y.AbstractType<any>;
type Inserted = Y.XmlElement | Y.XmlText;

const typeOf = (item: Y.Item): unknown => (item.content instanceof Y.ContentType ? item.content.type : null);
function kids(type: AnyType): Y.Item[] {
  const out: Y.Item[] = [];
  for (let n = type._start; n !== null; n = n.right) if (!n.deleted && n.countable) out.push(n);
  return out;
}
function node(name: string, inside: Inserted[] = []): Y.XmlElement {
  const el = new Y.XmlElement(name);
  if (inside.length > 0) el.insert(0, inside);
  return el;
}

/** Applies an update that passed the gate and fills what it left empty, in one turn: Hocuspocus sends both as one. Returns the number of repairs. */
export function applyAndFill(doc: Y.Doc, update: Uint8Array, created: Y.ID[], origin: unknown, field = "default"): number {
  const touched = new Set<AnyType>();
  const note = (tr: Y.Transaction) => {
    for (const type of tr.changed.keys()) touched.add(type);
  };
  doc.on("afterTransaction", note);
  try {
    Y.applyUpdate(doc, update, origin);
  } finally {
    doc.off("afterTransaction", note);
  }
  for (const id of created) {
    const item = Y.getItem(doc.store, id) as Y.Item | Y.GC;
    if (item instanceof Y.Item && item.content instanceof Y.ContentType) touched.add(item.content.type);
  }
  return fillEmpty(doc, touched, REPAIR_ORIGIN, field);
}

/** What the schema wants in front of everything else in `type`; null when nothing is missing. */
function missing(type: AnyType, root: Y.XmlFragment): (() => Y.XmlElement) | null {
  // With its (empty) text: see fillEmptyBlocks in web/src/components/pages/pageGuard.ts.
  const paragraph = () => node("paragraph", [new Y.XmlText()]);
  // A page that nobody has ever written on stays empty: the editor makes its first paragraph.
  if (type === root) return type._length === 0 && type._start !== null ? paragraph : null;
  const rule = type instanceof Y.XmlElement ? ruleOf(type.nodeName) : null;
  if (rule?.kind === "list") return type._length === 0 ? () => node(rule.item, [paragraph()]) : null;
  if (rule?.kind !== "blocks") return null;
  if (type._length === 0) return paragraph;
  if (!rule.firstParagraph) return null;
  let first = type._start!;
  while (first.deleted) first = first.right!;
  return (typeOf(first) as Y.XmlElement).nodeName === "paragraph" ? null : paragraph;
}

function fillEmpty(doc: Y.Doc, types: Iterable<AnyType>, origin: unknown, field: string): number {
  const root = doc.getXmlFragment(field);
  const work: Array<{ type: Y.XmlFragment; make: () => Y.XmlElement }> = [];
  const hash = createHash("sha256").update(`${RULES} fill`);
  for (const type of types) {
    const make = missing(type, root);
    if (!make || !isLive(type)) continue;
    work.push({ type: type as Y.XmlFragment, make });
    // With the first thing that was ever in it: filled again later, it is another repair.
    for (const id of [type._item?.id, type._start?.id]) hash.update(id ? `${id.client}:${id.clock};` : "-;");
  }
  if (work.length === 0) return 0;
  doc.transact(() => as(doc, hash.digest(), () => work.forEach(({ type, make }) => type.insert(0, [make()]))), origin);
  return work.length;
}

function isLive(type: AnyType): boolean {
  for (let item = type._item; item; item = (item.parent as AnyType)._item) if (item.deleted) return false;
  return true;
}

/** Runs `work` with a client id taken from `digest`. */
function as(doc: Y.Doc, digest: Buffer, work: () => void): void {
  while (Y.getState(doc.store, digest.readUInt32BE(0)) > 0) digest = createHash("sha256").update(digest).digest();
  const own = doc.clientID;
  doc.clientID = digest.readUInt32BE(0);
  try {
    work();
  } finally {
    doc.clientID = own;
  }
}

/**
 * The whole page, when it comes from the database: what the schema does not know
 * or allow becomes paragraphs with its text (formatting is lost), or goes when it
 * has none. Returns how much was taken out and how much was filled.
 */
export function normalizePage(doc: Y.Doc, origin: unknown, field = "default"): { converted: number; filled: number } {
  const found: Y.XmlFragment[] = [];
  const bad: Y.Item[] = [];
  const copies: Array<() => void> = [];

  const visit = (type: Y.XmlFragment, name: string, level: number): void => {
    found.push(type);
    const inText = ruleOf(name)?.kind === "text";
    let stays: Inserted | null = null; // the last child that does
    let run: Y.Item[] = []; // neighbours that do not
    const endRun = (): void => {
      const after = stays;
      const lines = run.flatMap((item) => linesOf(item, inText));
      if (lines.length > 0) copies.push(() => insertLines(type, name, after, lines));
      for (const item of run) bad.push(item);
      run = [];
    };
    for (const item of kids(type)) {
      const child = typeOf(item);
      if (child instanceof Y.XmlText && mayHold(name, TEXT)) {
        // Two texts that only now touch become one: people typing in two get every word twice.
        const into = run.length > 0 && stays instanceof Y.XmlText ? stays : null;
        endRun();
        if (into) {
          copies.push(() => append(into, child, name));
          bad.push(item);
        } else stays = child;
        for (let n = child._start; n; n = n.right) if (!n.deleted && !fitsInText(n.content, name)) bad.push(n);
      } else if (child instanceof Y.XmlElement && mayHold(name, child.nodeName) && hasRoom(child.nodeName, level + 1) && (ruleOf(child.nodeName)!.kind !== "leaf" || child.length === 0)) {
        endRun();
        stays = child;
        for (const n of child._map.values()) if (!n.deleted && !(n.content instanceof Y.ContentAny && n.content.arr.every(isPlain))) bad.push(n);
        visit(child, child.nodeName, level + 1);
      } else run.push(item);
    }
    endRun();
  };
  visit(doc.getXmlFragment(field), "doc", 1);

  if (bad.length > 0) {
    const digest = createHash("sha256").update(`${RULES} normalize`).update(Y.encodeStateAsUpdate(doc)).digest();
    doc.transact((tr) => {
      as(doc, digest, () => copies.forEach((copy) => copy()));
      for (const item of bad) item.delete(tr);
    }, origin);
  }
  return { converted: bad.length, filled: fillEmpty(doc, found, origin, field) };
}

/** The characters of `from`, with the marks that fit in `parent`, at the end of `into`. */
function append(into: Y.XmlText, from: Y.XmlText, parent: string): void {
  for (const { insert, attributes = {} } of from.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
    if (typeof insert !== "string") continue;
    const marks = Object.entries(attributes).filter(([mark, value]) => parent !== "codeBlock" && isMark(mark) && markValueFits(mark, value));
    into.insert(into.length, insert, Object.fromEntries(marks));
  }
}

function fitsInText(content: Y.Item["content"], parent: string): boolean {
  if (content instanceof Y.ContentString) return true;
  if (!(content instanceof Y.ContentFormat) || !isMark(content.key)) return false;
  return (content.value as unknown) === null || (parent !== "codeBlock" && markValueFits(content.key, content.value));
}

/** The text in something that cannot stay, one string per block. */
function linesOf(item: Y.Item, inText: boolean): string[] {
  const lines = [""];
  const visit = (t: unknown, inline: boolean): void => {
    if (typeof t === "string") lines[lines.length - 1] += t;
    else if (t instanceof Y.Text) for (const run of t.toDelta() as Array<{ insert: unknown }>) visit(run.insert, inline);
    else if (t instanceof Y.XmlFragment) {
      if (!inline || (t as Y.XmlElement).nodeName === "hardBreak") lines.push("");
      const within = inline || ruleOf((t as Y.XmlElement).nodeName ?? "")?.kind === "text";
      for (const kid of t.toArray() as unknown[]) visit(kid, within);
      if (!inline) lines.push("");
    }
  };
  visit(item.content instanceof Y.ContentString ? item.content.str : typeOf(item), inText);
  return lines.filter((line) => line !== "");
}

function insertLines(into: Y.XmlFragment, name: string, after: Inserted | null, lines: string[]): void {
  const rule = ruleOf(name);
  const put = (nodes: Inserted[]) => (after ? into.insertAfter(after, nodes) : into.insert(0, nodes));
  if (rule?.kind === "text") {
    const str = lines.join(rule.code ? "\n" : " ");
    // Into the text in front of it: two people typing in a paragraph of two texts lose characters in the browser.
    if (after instanceof Y.XmlText) after.insert(after.length, str, {});
    else put([new Y.XmlText(str)]);
    return;
  }
  const paragraphs = lines.map((line) => node("paragraph", [new Y.XmlText(line)]));
  put(rule?.kind === "list" ? [node(rule.item, paragraphs)] : paragraphs);
}

/** True when anything in the document nests deeper than HARD_DEPTH; walks without recursion. Such a state never comes from collab. */
export function nestsTooDeep(doc: Y.Doc): boolean {
  let level: AnyType[] = [...doc.share.values()];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > HARD_DEPTH) return true;
    const next: AnyType[] = [];
    const add = (item: Y.Item) => {
      if (!item.deleted && item.content instanceof Y.ContentType) next.push(item.content.type);
    };
    for (const type of level) {
      for (let n = type._start; n; n = n.right) add(n);
      type._map.forEach(add);
    }
    level = next;
  }
  return false;
}
