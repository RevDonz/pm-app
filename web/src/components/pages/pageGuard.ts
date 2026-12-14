// The browser's second layer against Yjs documents that no normal client can make. collab repairs them first
// (and keeps their text); this only has to keep the tab alive when one gets through: y-tiptap throws on these
// shapes, or nests so deeply that the tab crashes, for everyone who opens the page.
//
// It only ever deletes. The deletions carry the provider's origin, so the provider does not send them now and they
// do not count as a change of this person; collab stays the one place that changes a page on its own. They do
// go out with the next reconnect, though: Yjs' handshake carries every deletion. collab knows the ones that only
// follow its own repair (T16c).

import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap";
import type { Schema } from "@tiptap/pm/model";
import * as Y from "yjs";

/** The deepest level of a page, the document being 1 and text a level of its own (MaxPageDocDepth in pagedoc.go). */
export const MAX_PAGE_DEPTH = 64;
/** The fragment that holds the page, here and in collab. */
export const PAGE_FIELD = "default";

const isPlain = (v: unknown) => v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

/** Adds to `bad` what may not be in `from` (nodes with their level) or, for new content, anywhere below. */
function inspect(from: [Y.XmlFragment, number][], isNew: (item: Y.Item) => boolean, bad: Y.Item[]) {
  for (let at = from.pop(); at; at = from.pop()) {
    const [parent, level] = at;
    for (let item = parent._start; item; item = item.right) {
      if (item.deleted || !item.countable || !isNew(item)) continue;
      const kid = item.content instanceof Y.ContentType ? item.content.type : null;
      const isElement = kid instanceof Y.XmlElement && kid.nodeName !== "text" && kid.nodeName !== "doc";
      if (level >= MAX_PAGE_DEPTH || !(isElement || (kid instanceof Y.XmlText && parent instanceof Y.XmlElement))) bad.push(item);
      else if (isElement) from.push([kid, level + 1]);
    }
    if (parent instanceof Y.XmlElement) {
      for (const item of parent._map.values()) if (!item.deleted && !item.content.getContent().every(isPlain)) bad.push(item);
    }
  }
}

/** Blocks that the schema does not allow to be empty. */
const NEVER_EMPTY = new Set(["blockquote", "bulletList", "orderedList", "listItem", "taskList", "taskItem"]);

function remove(document: Y.Doc, bad: Y.Item[], origin: unknown) {
  if (bad.length === 0) return;
  // A list or quote that loses all it holds goes too; left empty it would not fit the schema and lock the editor.
  const lost = new Map<unknown, number>();
  for (let n = 0; n < bad.length; n++) {
    const parent: unknown = bad[n].parent;
    if (bad[n].parentSub !== null || !(parent instanceof Y.XmlElement) || !NEVER_EMPTY.has(parent.nodeName)) continue;
    const count = (lost.get(parent) ?? 0) + bad[n].length;
    lost.set(parent, count);
    if (count === parent.length && parent._item) bad.push(parent._item);
  }
  document.transact((tr) => {
    // Yjs deletes and later collects a nested type recursively, which overflows the stack for thousands of
    // levels. So: everything below too, innermost first, and kept from its garbage collector.
    const all = [...bad];
    for (let n = 0; n < all.length; n++) {
      const { content } = all[n];
      if (!(content instanceof Y.ContentType)) continue;
      for (let item = content.type._start; item; item = item.right) if (!item.deleted) all.push(item);
      for (const item of content.type._map.values()) if (!item.deleted) all.push(item);
    }
    for (const item of all.reverse()) {
      item.keep = true;
      item.delete(tr);
    }
  }, origin);
}

/** Removes the impossible shapes from the whole page: before an editor binds to it. */
export function prunePage(document: Y.Doc, origin: unknown): void {
  const bad: Y.Item[] = [];
  inspect([[document.getXmlFragment(PAGE_FIELD), 1]], () => true, bad);
  remove(document, bad, origin);
}

/**
 * The same for what each update from outside brings, before any observer (the editor) sees it. It looks at the
 * changed nodes and what is new in them, so typing in a large page costs nothing. Returns the unsubscriber.
 */
export function guardPage(document: Y.Doc, origin: unknown): () => void {
  const root = document.getXmlFragment(PAGE_FIELD);
  const onTransaction = (tr: Y.Transaction) => {
    if (tr.local) return;
    const changed: [Y.XmlFragment, number][] = [];
    for (const type of tr.changed.keys() as Iterable<unknown>) {
      if (!(type instanceof Y.XmlFragment)) continue;
      const level = levelOf(type, root);
      if (level !== null) changed.push([type, level]);
    }
    const bad: Y.Item[] = [];
    inspect(changed, (item) => item.id.clock >= (tr.beforeState.get(item.id.client) ?? 0), bad);
    remove(document, bad, origin);
  };
  document.on("beforeObserverCalls", onTransaction);
  return () => document.off("beforeObserverCalls", onTransaction);
}

/**
 * Gives every empty text block that this change made or emptied an empty Y.XmlText (T22b). Without one, two
 * people who start to type in the same empty line each make their own, and y-tiptap joins two texts by
 * rewriting them: letters get lost or come twice. For own changes only, in their transaction: a colleague's
 * block filled here as well would have two texts again.
 */
export function fillEmptyBlocks(tr: Y.Transaction, isTextBlock: (name: string) => boolean): void {
  const isNew = (item: Y.Item) => item.id.clock >= (tr.beforeState.get(item.id.client) ?? 0);
  const todo = ([...tr.changed.keys()] as unknown[]).filter((t) => t instanceof Y.XmlFragment);
  for (let type = todo.pop(); type; type = todo.pop()) {
    if (type._item?.deleted) continue;
    if (type instanceof Y.XmlElement && type.length === 0 && isTextBlock(type.nodeName)) {
      type.insert(0, [new Y.XmlText()]);
      continue;
    }
    for (let item = type._start; item; item = item.right) {
      if (!item.deleted && isNew(item) && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement) todo.push(item.content.type);
    }
  }
}

/** The level of a node of the page; null when it is not (or no longer) in it. */
function levelOf(type: Y.XmlFragment, root: Y.XmlFragment): number | null {
  let level = 1;
  for (let at = type; at !== root; level++) {
    if (!at._item || at._item.deleted) return null;
    at = at._item.parent as Y.XmlFragment;
  }
  return level;
}

/** Can an editor with this schema show and edit all of the page? Changes nothing. */
export function fitsSchema(document: Y.Doc, schema: Schema): boolean {
  try {
    if (document.getXmlFragment(PAGE_FIELD).length === 0) return true; // never edited
    schema.nodeFromJSON(yDocToProsemirrorJSON(document, PAGE_FIELD)).check();
    return true;
  } catch {
    return false;
  }
}
