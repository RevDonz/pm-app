import { createHash } from "node:crypto";
import * as Y from "yjs";
import { textOf } from "./content.js";
import { DOC_RULE, isItem, isMark, isPlain, isReserved, markName, markValueFits, MAX_DEPTH, ruleOf, type NodeRule } from "./schema.js";

/**
 * Keeps a page's Yjs document within the schema, without losing or doubling a
 * character.
 *
 * Why here: a browser whose schema a node does not fit either deletes it with
 * its text (y-tiptap's default) or stops editing (enableContentCheck, our
 * choice). Somebody has to mend the document, and only collab can do it once:
 * browsers mending at the same time would each insert their own copy.
 *
 * Two kinds of repair:
 * - in place, for what simultaneous edits by ordinary editors cause: marks in a
 *   code block are taken off (and unknown marks anywhere: thousands of them make
 *   a browser throw, and no text is lost with a mark), an item or quote without its paragraph gets an
 *   empty one, a list without items goes. No text moves.
 * - moving, for what no editor writes (text at the root, a paragraph in a
 *   paragraph, a map or an element called "text", nesting
 *   deeper than 64) and, only on load, for nodes of a newer version. Yjs cannot move or rename a node, so the text is copied
 *   into paragraphs and the original is deleted.
 *
 * Somebody may still be typing into an original (a tab with unsent changes when
 * collab restarts). Yjs drops such late text because its parent is deleted, so
 * each moving repair remembers where every character went (a `Region`), and the
 * late update is replayed there: inserted text, new blocks and deletions. This
 * relies on the order of Hocuspocus's sync: it asks a client for its changes
 * before it sends the page, so a tab answers before it has seen the repair.
 *
 * The same document gets the same repair, byte for byte: the client id of a
 * repair is a hash of what it repairs. Two collab processes, or one before and
 * after a restart, therefore make changes that merge into one.
 */

/** The origin of live repairs: a local change that Hocuspocus stores and broadcasts, with no author. */
export const REPAIR_ORIGIN = Object.freeze({ source: "local" as const, context: {}, repair: true });

/** An update that nests deeper is refused before it is applied: Yjs itself recurses when it deletes nodes. */
export const HARD_DEPTH = 256;
/** From this depth on a block that goes past MAX_DEPTH is flattened (the deepest such block, not the whole list). */
const FLATTEN_FROM = MAX_DEPTH - 6;
/** Moved regions remembered per document. */
const MAX_REGIONS = 200;

export type RepairResult = {
  /** In-place repairs: ordinary editors cause them now and then. */
  fixed: number;
  /** Moving repairs: only a broken or hostile client causes them live. */
  moved: number;
  /** Characters of late text that were replayed. */
  rescued: number;
  /** Encoded size of the repair. */
  bytes: number;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Yjs types are invariant in their event type
type AnyType = Y.AbstractType<any>;
type Decoded = ReturnType<typeof Y.decodeUpdate>;
type Struct = Decoded["structs"][number];
type Branch = Y.XmlFragment; // an XmlElement is one too
/**
 * Where the children of a dissolved node go: after `end`, the first ones after
 * `start` (null: at the front). `outer`: the slot this one lies in.
 */
type Slot = { parent: Branch; start: Y.ID | null; end: Y.ID | null; outer?: Slot };
type Target =
  /** Characters that were copied: the first one is now `to`. */
  | { is: "chars"; text: Y.XmlText; to: Y.ID }
  /** A place in a copied text (deleted characters, formatting). */
  | { is: "gap"; text: Y.XmlText; after: Y.ID | null }
  /** A node or text that has a copy. */
  | { is: "node"; type: Y.XmlElement | Y.XmlText }
  /** A dissolved node. */
  | { is: "slot"; slot: Slot };
type Range = { clock: number; len: number; target: Target; region: Region };
/** One moving repair: the ids it covers, to recognise a client that has already seen it. */
type Region = {
  ids: Array<{ client: number; clock: number; len: number }>;
  /** Moved because it was nested too deep. */
  deep: boolean;
};
type Place = { parent: Branch | Y.XmlText; after: Y.ID | null; before?: Y.ID; slot?: Slot; region: Region };

export type Prepared = { decoded: Decoded; before: Map<number, number>; nodes: number; depth: number };

const isElement = (v: unknown): v is Y.XmlElement => v instanceof Y.XmlElement;
const isText = (v: unknown): v is Y.XmlText => v instanceof Y.XmlText;
const typeOf = (item: Y.Item): unknown => (item.content instanceof Y.ContentType ? item.content.type : null);
const same = (a: Y.ID, b: Y.ID) => a.client === b.client && a.clock === b.clock;

/** The items of a type in order, deleted ones included. */
function* items(type: AnyType): Generator<Y.Item> {
  for (let n = type._start; n !== null; n = n.right) yield n;
}
const isLive = (n: Y.Item) => !n.deleted && n.countable;
const kids = (type: AnyType): Y.Item[] => [...items(type)].filter(isLive);
/** The nearest live neighbours. */
function previous(n: Y.Item): Y.Item | null {
  let l = n.left;
  while (l && !isLive(l)) l = l.left;
  return l;
}
function next(n: Y.Item): Y.Item | null {
  let l = n.right;
  while (l && !isLive(l)) l = l.right;
  return l;
}
function firstLive(type: AnyType): Y.Item | null {
  for (const n of items(type)) if (isLive(n)) return n;
  return null;
}
const lastId = (n: Y.Item): Y.ID => Y.createID(n.id.client, n.id.clock + n.length - 1);

export class PageRepair {
  private readonly root: Y.XmlFragment;
  /** By client and clock. They never overlap: an id dies when it is moved. */
  private readonly ranges = new Map<number, Range[]>();
  private regions: Region[] = [];
  private result: RepairResult = { fixed: 0, moved: 0, rescued: 0, bytes: 0 };
  /** On load nodes of a newer version are turned into plain ones too. */
  private loading = false;
  private region: Region = { ids: [], deep: false };
  private tr!: Y.Transaction;

  constructor(
    private readonly doc: Y.Doc,
    field = "default",
  ) {
    this.root = doc.getXmlFragment(field);
  }

  /**
   * The update in the order it has to be applied. One that nests too deep comes
   * without its deletions first: the browser that sent it may already have cut
   * off its own deepest text, and that text is moved up before it is deleted.
   */
  parts(update: Uint8Array, { decoded, depth }: Prepared): Uint8Array[] {
    if (depth < MAX_DEPTH || decoded.ds.clients.size === 0) return [update];
    const at = update.length - deleteSetSize(decoded.ds);
    const structs = Uint8Array.from([...update.subarray(0, at), 0]);
    try {
      if (Y.decodeUpdate(structs).structs.length !== decoded.structs.length) return [update];
    } catch {
      return [update]; // not encoded the way Yjs does it
    }
    return [structs, Uint8Array.from([0, ...update.subarray(at)])];
  }

  /** Repairs the whole document, before anybody is connected to it. */
  load(origin: unknown): RepairResult {
    return this.run(origin, () => {
      this.loading = true;
      try {
        this.fix(this.root, 1, kids(this.root));
      } finally {
        this.loading = false;
      }
    });
  }

  /**
   * Looks at an update before it is applied. Null when it nests so deep that it
   * must not be applied at all (no editor comes near that).
   */
  prepare(decoded: Decoded): Prepared | null {
    const before = new Map<number, number>();
    let nodes = 0;
    let types = false;
    for (const s of decoded.structs) {
      if (!before.has(s.id.client)) before.set(s.id.client, Y.getState(this.doc.store, s.id.client));
      if (!(s instanceof Y.Item)) continue;
      if (s.content instanceof Y.ContentType) types = true;
      if (!(s.content instanceof Y.ContentString || s.content instanceof Y.ContentDeleted)) nodes += s.content.getLength();
    }
    const depth = types ? this.depthOf(decoded) : 0;
    return depth > HARD_DEPTH ? null : { decoded, before, nodes, depth };
  }

  /**
   * After the update was applied in `transactions` (Yjs may add one that tidies up
   * formatting): replays what came too late for a moved node and repairs what
   * the update broke.
   */
  after(p: Prepared, transactions: Y.Transaction[]): RepairResult {
    const changed = new Set(transactions.flatMap((tr) => [...tr.changed.keys()]));
    const late = this.ranges.size > 0 && this.touchesRegion(p);
    if (changed.size === 0 && !late) return { fixed: 0, moved: 0, rescued: 0, bytes: 0 };
    return this.run(REPAIR_ORIGIN, () => {
      // First, while only what came too late is deleted: a node moved below would look the same.
      if (late) this.replay(p);
      const fresh = this.newChildren(transactions);
      for (const type of changed) {
        if (!(type instanceof Y.XmlFragment || isText(type))) continue;
        const depth = this.depthIn(type);
        if (depth === null) continue; // deleted, or not part of the page
        if (isText(type)) this.fixText(type);
        else this.fix(type, depth, fresh.get(type) ?? []);
        const parent = type._item?.parent;
        if (parent instanceof Y.XmlFragment) this.settle(parent);
      }
    });
  }

  private run(origin: unknown, work: () => void): RepairResult {
    const result = (this.result = { fixed: 0, moved: 0, rescued: 0, bytes: 0 });
    const size = (update: Uint8Array) => (result.bytes += update.byteLength);
    const own = this.doc.clientID;
    this.doc.on("update", size);
    try {
      this.doc.transact((tr) => {
        this.tr = tr;
        work();
      }, origin);
    } finally {
      this.doc.clientID = own;
      this.doc.off("update", size);
    }
    return result;
  }

  /** The live nodes that came with these transactions, by parent: the work is bounded by the update, not the page. */
  private newChildren(transactions: Y.Transaction[]): Map<AnyType, Y.Item[]> {
    const fresh = new Map<AnyType, Y.Item[]>();
    const before = transactions[0]?.beforeState;
    if (!before) return fresh;
    for (const client of [...this.doc.store.clients.keys()].sort((a, b) => a - b)) {
      const structs = this.doc.store.clients.get(client)!;
      const from = before.get(client) ?? 0;
      if (from >= Y.getState(this.doc.store, client)) continue;
      for (let i = Y.findIndexSS(structs, from); i < structs.length; i++) {
        const n = structs[i];
        if (!(n instanceof Y.Item) || !isLive(n) || n.parentSub !== null || !(n.parent instanceof Y.XmlFragment)) continue;
        const list = fresh.get(n.parent);
        if (list) list.push(n);
        else fresh.set(n.parent, [n]);
      }
    }
    return fresh;
  }

  // --- what is wrong ---

  /** Repairs `type` (depth: the doc is 1) as far as `list`, its new children, is concerned, and all that is in them. */
  private fix(type: Branch, depth: number, list: Y.Item[]): void {
    const rule = this.rule(type);
    if (isElement(type)) this.fixAttributes(type);
    if (!rule) this.fixUnknown(type, depth, list);
    else if (rule.kind === "leaf") this.fixLeaf(type as Y.XmlElement, rule.inline);
    else if (rule.kind === "text") this.fixTextblock(type as Y.XmlElement, rule.code, depth, list);
    else {
      const together = new Set<Y.Item>();
      const alone: Y.Item[] = [];
      for (const item of list) {
        const child = typeOf(item);
        if (this.mayStay(child, rule, depth + 1)) this.fix(child as Y.XmlElement, depth + 1, kids(child as Y.XmlElement));
        else if (rule.kind === "blocks" && isElement(child) && !isInline(child)) alone.push(item);
        else together.add(item);
      }
      for (const item of alone) this.dissolve([item], type);
      // Neighbours that may not be here go into one paragraph or item.
      for (const item of together) {
        let first = item;
        for (let l = previous(first); l && together.has(l); l = previous(l)) first = l;
        const run: Y.Item[] = [];
        for (let n: Y.Item | null = first; n && together.has(n); n = next(n)) {
          run.push(n);
          together.delete(n);
        }
        this.dissolve(run, type);
      }
      this.settle(type);
    }
  }

  private mayStay(child: unknown, parent: NodeRule, depth: number): boolean {
    if (!isElement(child) || this.tooDeep(child, depth)) return false;
    const rule = ruleOf(child.nodeName);
    // A newer version's node is left alone while people are connected: an old tab
    // stops editing and reloads, a new one can go on.
    if (!rule) return !this.loading && !isReserved(child.nodeName);
    if (parent.kind === "list") return child.nodeName === parent.item;
    return !isItem(child.nodeName) && !isInline(child) && !(rule.kind === "leaf" && kids(child).length > 0);
  }

  private fixUnknown(type: Branch, depth: number, list: Y.Item[]): void {
    for (const item of list) {
      const child = typeOf(item);
      if (isText(child)) this.fixText(child);
      else if (isElement(child) && !isReserved(child.nodeName) && !this.tooDeep(child, depth + 1)) this.fix(child, depth + 1, kids(child));
      else this.dissolve([item], type);
    }
  }

  /** Something was put into a node that cannot hold anything: it goes next to it. */
  private fixLeaf(leaf: Y.XmlElement, inline: boolean): void {
    const inside = kids(leaf);
    const parent = leaf._item?.parent;
    if (inside.length === 0 || !(parent instanceof Y.XmlFragment)) return;
    const after = leaf._item!.id;
    this.move(inside, leaf, (slot) => (inline ? this.copyInline(inside, slot, isCode(parent)) : this.copyBlocks(inside, slot)), { parent, start: after, end: after });
  }

  private fixTextblock(block: Y.XmlElement, code: boolean, depth: number, list: Y.Item[]): void {
    for (const item of list) {
      const child = typeOf(item);
      if (isText(child)) {
        this.fixText(child);
        continue;
      }
      if (isElement(child)) {
        const rule = ruleOf(child.nodeName);
        if (rule && !isInline(child)) {
          // A block inside a paragraph: behind the paragraph, in its parent.
          const after = block._item!.id;
          this.move([item], block, (slot) => this.copyBlocks([item], slot), { parent: block._item!.parent as Branch, start: after, end: after });
          continue;
        }
        const stays = rule ? !code && !firstLive(child) : !this.loading && !isReserved(child.nodeName) && !this.tooDeep(child, depth + 1);
        if (stays) {
          this.fix(child, depth + 1, kids(child));
          continue;
        }
      }
      const at = this.before(item);
      this.move([item], block, (slot) => this.copyInline([item], slot, code), { parent: block, start: at, end: at });
    }
  }

  /**
   * Marks that may not be here, marks given twice, and things that are not text.
   * Yjs keeps a mark as items of their own, so they can simply be deleted: one
   * pass, however many there are, and the same in every process.
   */
  private fixText(text: Y.XmlText): void {
    const formats: Y.Item[] = [];
    const others: Y.Item[] = [];
    for (const n of items(text)) {
      if (n.deleted || n.content instanceof Y.ContentString) continue;
      if (n.content instanceof Y.ContentFormat) formats.push(n);
      else if (n.countable) others.push(n);
    }
    // An embed: no editor of ours writes one and none shows it, nor anything in it.
    for (const n of others) n.delete(this.tr);
    if (others.length > 0) {
      forgetPositions(text);
      this.result.moved += 1;
    }
    if (formats.length === 0) return;
    const code = isCode(text._item?.parent);
    const format = (n: Y.Item) => n.content as Y.ContentFormat;
    // Which spelling of a mark counts when there are several: `bold`, else the first.
    const spelling = new Map<string, string>();
    for (const n of formats) {
      const name = markName(format(n).key);
      const other = spelling.get(name);
      if (other === undefined || format(n).key === name || (other !== name && format(n).key < other)) spelling.set(name, format(n).key);
    }
    let off = 0;
    for (const n of formats) {
      const { key, value } = format(n) as { key: string; value: unknown };
      const name = markName(key);
      if (!code && isMark(name) && spelling.get(name) === key && (value === null || markValueFits(name, value))) continue;
      n.delete(this.tr);
      off += 1;
    }
    if (off === 0) return;
    forgetPositions(text);
    this.result.fixed += 1;
  }

  /** An attribute holds a plain value; an object in one could make every comparison of the node fail. */
  private fixAttributes(el: Y.XmlElement): void {
    const bad = Object.entries(el.getAttributes() as Record<string, unknown>).filter(([, value]) => !isPlain(value));
    if (bad.length === 0) return;
    this.as("attributes", [el], () => {
      for (const [name] of bad) el.removeAttribute(name);
    });
    this.result.moved += 1;
  }

  /** The rules about what must be there: an item starts with a paragraph, a quote is not empty, a list has items. */
  private settle(type: Branch): void {
    const rule = this.rule(type);
    if (!rule || type === this.root || type._item?.deleted) return;
    const child = firstLive(type);
    if (rule.kind === "list" && !child) {
      const item = type._item!;
      const parent = item.parent as Branch;
      const after = this.before(item);
      // Nobody's text is in it, but somebody may be adding an item right now: remember where it was.
      this.move([item], parent, (slot) => this.copyBlocks([item], slot), { parent, start: after, end: after }, "fixed");
      this.settle(parent);
      return;
    }
    if (rule.kind !== "blocks") return;
    const first = child ? typeOf(child) : null;
    const missing = rule.firstParagraph ? !first || (isElement(first) && ruleOf(first.nodeName) !== null && first.nodeName !== "paragraph") : !first;
    if (!missing) return;
    this.as("paragraph", [type], () => type.insert(0, [new Y.XmlElement("paragraph")]));
    this.result.fixed += 1;
  }

  private rule(type: Branch): NodeRule | null {
    return type === this.root ? DOC_RULE : isElement(type) ? ruleOf(type.nodeName) : null;
  }

  /** The id of the last thing before `item` that is still there (null: none). */
  private before(item: Y.Item): Y.ID | null {
    const n = previous(item);
    return n && lastId(n);
  }

  /** The item with this id, as it is now. */
  private item(id: Y.ID): Y.Item {
    return Y.getItem(this.doc.store, id) as Y.Item;
  }

  private tooDeep(el: Y.XmlElement, depth: number): boolean {
    if (depth < FLATTEN_FROM) return false;
    const rule = ruleOf(el.nodeName);
    if (rule && (rule.kind === "text" || isItem(el.nodeName))) return false; // its list or quote goes instead
    return depth + height(el) > MAX_DEPTH;
  }

  // --- moving ---

  /** Takes `run` (neighbours in `parent`) apart into paragraphs, in the same place. */
  private dissolve(run: Y.Item[], parent: Branch): void {
    const after = this.before(run[0]!);
    const rule = this.rule(parent);
    this.move(
      run,
      parent,
      (slot) => {
        if (rule?.kind !== "list") return this.copyBlocks(run, slot);
        const item = new Y.XmlElement(rule.item);
        this.insert(slot, item);
        this.copyBlocks(run, { parent: item, start: null, end: null });
        this.fillItem(item);
      },
      { parent, start: after, end: after },
    );
  }

  private fillItem(item: Y.XmlElement): void {
    const first = firstLive(item);
    const child = first ? typeOf(first) : null;
    if (!isElement(child) || child.nodeName !== "paragraph") item.insert(0, [new Y.XmlElement("paragraph")]);
  }

  /** Copies `run` with `copy`, then deletes it from `from`. */
  private move(run: Y.Item[], from: Branch, copy: (slot: Slot) => void, slot: Slot, count: "moved" | "fixed" = "moved"): void {
    // Also about its surroundings: the same node elsewhere is another repair.
    const right = slot.start ? this.item(slot.start).right : slot.parent._start;
    this.as("move", [...run, slot.parent._item?.id ?? null, slot.start, right?.id ?? null], () => {
      const level = (this.depthIn(from) ?? 0) + 1;
      this.region = { ids: [], deep: run.some((n) => isElement(typeOf(n)) && level + height(typeOf(n) as Y.XmlElement) > MAX_DEPTH) };
      copy(slot);
      for (const n of run) n.delete(this.tr);
      this.regions.push(this.region);
    });
    this.result[count] += 1;
    if (this.regions.length > 2 * MAX_REGIONS) {
      this.regions = this.regions.slice(-MAX_REGIONS);
      const known = new Set(this.regions);
      for (const [client, list] of this.ranges) {
        const rest = list.filter((x) => known.has(x.region));
        if (rest.length > 0) this.ranges.set(client, rest);
        else this.ranges.delete(client);
      }
    }
  }

  private copyBlocks(run: Iterable<Y.Item>, slot: Slot): void {
    let line: Slot | null = null; // an open paragraph for neighbouring inline content
    let gap: Slot | null = null; // where deleted neighbours were: one place, so late nodes keep their order
    for (const n of run) {
      if (!isLive(n)) {
        if (!gap || gap.start !== slot.end) gap = { parent: slot.parent, start: slot.end, end: slot.end, outer: slot };
        this.map(n, { is: "slot", slot: gap });
        continue;
      }
      const child = typeOf(n);
      if (!isElement(child) || isInline(child)) {
        if (!line && !isElement(child) && textOf(child ?? n.content.getContent()[0]) === "") {
          // Nothing to show (a map, an empty text): no paragraph for it. What was
          // deleted in it counts as well: the next character may refer to it.
          const place: Target = { is: "slot", slot: { parent: slot.parent, start: slot.end, end: slot.end, outer: slot } };
          this.map(n, place);
          if (child instanceof Y.AbstractType) for (const inside of items(child)) this.map(inside, place);
          continue;
        }
        if (!line) {
          const p = this.insert(slot, new Y.XmlElement("paragraph"));
          line = { parent: p, start: null, end: null };
        }
        this.copyInline([n], line, false);
        continue;
      }
      line = null;
      const rule = ruleOf(child.nodeName);
      if (rule?.kind === "text") {
        const block = this.insert(slot, this.element(child, rule));
        this.map(n, { is: "node", type: block });
        this.copyTextblock(child, block, rule.code, slot);
      } else if (rule?.kind === "leaf") {
        this.map(n, { is: "node", type: this.insert(slot, this.element(child, rule)) });
        this.copyBlocks(items(child), slot);
      } else {
        const inner: Slot = { parent: slot.parent, start: slot.end, end: slot.end, outer: slot };
        this.map(n, { is: "slot", slot: inner });
        this.copyBlocks(items(child), inner);
        slot.end = inner.end;
      }
    }
  }

  private copyTextblock(from: Y.XmlElement, to: Y.XmlElement, code: boolean, outside: Slot): void {
    const inside: Slot = { parent: to, start: null, end: null };
    for (const n of items(from)) {
      const child = typeOf(n);
      if (isLive(n) && isElement(child) && ruleOf(child.nodeName) && !isInline(child)) this.copyBlocks([n], outside);
      else this.copyInline([n], inside, code);
    }
  }

  private copyInline(run: Iterable<Y.Item>, slot: Slot, code: boolean): void {
    for (const n of run) {
      if (!isLive(n)) {
        this.map(n, { is: "slot", slot: { parent: slot.parent, start: slot.end, end: slot.end, outer: slot } });
        continue;
      }
      const child = typeOf(n);
      if (isText(child)) {
        const text = this.insert(slot, new Y.XmlText());
        text.applyDelta(plainDelta(child, code));
        this.map(n, { is: "node", type: text });
        this.mapText(child, text);
      } else if (isElement(child)) {
        const rule = ruleOf(child.nodeName);
        if (rule?.kind === "leaf" && rule.inline) {
          if (code) {
            const text = this.insert(slot, new Y.XmlText());
            text.insert(0, child.nodeName === "hardBreak" ? "\n" : "@");
            this.map(n, { is: "node", type: text });
          } else this.map(n, { is: "node", type: this.insert(slot, this.element(child, rule)) });
          this.copyInline(items(child), slot, code);
        } else {
          const inner: Slot = { parent: slot.parent, start: slot.end, end: slot.end, outer: slot };
          this.map(n, { is: "slot", slot: inner });
          this.copyInline(items(child), inner, code);
          slot.end = inner.end;
        }
      } else {
        // Not something an editor writes; text in it stays.
        const str = n.content instanceof Y.ContentString ? n.content.str : child instanceof Y.AbstractType ? textOf(child) : "";
        this.map(n, { is: "slot", slot: { parent: slot.parent, start: slot.end, end: slot.end, outer: slot } });
        if (str !== "") this.insert(slot, new Y.XmlText()).insert(0, str);
      }
    }
  }

  private element(from: Y.XmlElement, rule: NodeRule): Y.XmlElement {
    const el = new Y.XmlElement(from.nodeName);
    for (const [name, want] of Object.entries(rule.attrs)) {
      const value: unknown = from.getAttribute(name);
      if (typeof value === want) el.setAttribute(name, value as string);
    }
    return el;
  }

  private insert<T extends Y.XmlElement | Y.XmlText>(slot: Slot, type: T): T {
    this.insertAt(slot.parent, slot.end, type);
    slot.end = type._item!.id;
    return type;
  }

  /** Inserts right behind the node with this id (null: at the front), without counting through the page. */
  private insertAt(parent: Branch, after: Y.ID | null, type: Y.XmlElement | Y.XmlText): void {
    const item = after && this.item(after);
    if (item && item.parent === parent) parent.insertAfter(item, [type]);
    else parent.insert(0, [type]);
  }

  /** Runs `work` with a client id that is a hash of what it is about (see the class comment). */
  private as(what: string, about: Array<Y.Item | AnyType | Y.ID | null>, work: () => void): void {
    const h = createHash("sha256").update(what);
    const ids = (n: Y.Item) => {
      h.update(`${n.id.client}:${n.id.clock}:${n.length}:${n.deleted ? 1 : 0};`);
      const type = n.deleted ? null : typeOf(n);
      if (type instanceof Y.AbstractType) inside(type);
    };
    const inside = (type: AnyType) => {
      h.update("(");
      for (const n of items(type)) ids(n);
      for (const n of [...type._map.values()].sort((a, b) => a.id.client - b.id.client || a.id.clock - b.id.clock)) ids(n);
      h.update(")");
    };
    for (const a of about) {
      if (a instanceof Y.Item) ids(a);
      else if (a instanceof Y.AbstractType) {
        h.update(a._item ? `${a._item.id.client}:${a._item.id.clock}` : "root");
        inside(a);
      } else h.update(a ? `${a.client}:${a.clock}` : "-");
    }
    let digest = h.digest();
    while (Y.getState(this.doc.store, digest.readUInt32BE(0)) > 0) digest = createHash("sha256").update(digest).digest();
    const own = this.doc.clientID;
    this.doc.clientID = digest.readUInt32BE(0);
    try {
      work();
    } finally {
      this.doc.clientID = own;
    }
  }

  // --- late changes ---

  private map(n: Y.Item, target: Target): void {
    this.mapIds(n.id, n.length, target);
    this.region.ids.push({ client: n.id.client, clock: n.id.clock, len: n.length });
  }

  private mapIds(id: Y.ID, len: number, target: Target): void {
    let list = this.ranges.get(id.client);
    if (!list) this.ranges.set(id.client, (list = []));
    const range = { clock: id.clock, len, target, region: this.region };
    if (list.length === 0 || list.at(-1)!.clock < id.clock) list.push(range);
    else list.splice(firstAfter(list, id.clock), 0, range);
  }

  /** Both texts hold the same characters, in different items. */
  private mapText(from: Y.XmlText, to: Y.XmlText): void {
    const copies = kids(to);
    let c = 0;
    let used = 0;
    let last: Y.ID | null = null;
    const take = (len: number, use: (id: Y.ID, at: number, n: number) => void) => {
      for (let at = 0; at < len; ) {
        const copy = copies[c]!;
        const n = Math.min(len - at, copy.length - used);
        use(Y.createID(copy.id.client, copy.id.clock + used), at, n);
        last = Y.createID(copy.id.client, copy.id.clock + used + n - 1);
        at += n;
        used += n;
        if (used === copy.length) {
          c += 1;
          used = 0;
        }
      }
    };
    for (const n of items(from)) {
      this.region.ids.push({ client: n.id.client, clock: n.id.clock, len: n.length });
      if (isLive(n) && n.content instanceof Y.ContentString) {
        take(n.length, (to_, at, len) => this.mapIds(Y.createID(n.id.client, n.id.clock + at), len, { is: "chars", text: to, to: to_ }));
      } else {
        if (isLive(n)) take(textOf(typeOf(n)).length, () => {});
        this.mapIds(n.id, n.length, { is: "gap", text: to, after: last });
      }
    }
  }

  private find(id: Y.ID): { range: Range; offset: number } | null {
    const list = this.ranges.get(id.client) ?? [];
    const r = list[firstAfter(list, id.clock)];
    return r && r.clock <= id.clock ? { range: r, offset: id.clock - r.clock } : null;
  }

  /** The ranges that a delete set touches. */
  private *deletedRanges(ds: Decoded["ds"]): Generator<{ r: Range; from: number; to: number }> {
    for (const [client, dels] of ds.clients) {
      const list = [...(this.ranges.get(client) ?? [])];
      for (const d of dels) {
        for (let i = firstAfter(list, d.clock); i < list.length && list[i]!.clock < d.clock + d.len; i++) {
          const r = list[i]!;
          yield { r, from: Math.max(d.clock, r.clock) - r.clock, to: Math.min(d.clock + d.len, r.clock + r.len) - r.clock };
        }
      }
    }
  }

  private touchesRegion(p: Prepared): boolean {
    for (const s of p.decoded.structs) if (s instanceof Y.Item && this.place(s, p.before.get(s.id.client) ?? 0)) return true;
    for (const hit of this.deletedRanges(p.decoded.ds)) return hit !== null;
    return false;
  }

  /** Where a struct that refers to a moved place belongs now; null when it does not. */
  private place(s: Y.Item, known: number): Place | null {
    for (const [id, after] of [
      // An item of which a part was known continues after that part.
      [known > s.id.clock ? Y.createID(s.id.client, known - 1) : s.origin, true],
      [s.rightOrigin, false],
    ] as const) {
      const hit = id && this.find(id);
      if (!hit) continue;
      const { target: t, region } = hit.range;
      if (t.is === "chars") {
        const at = Y.createID(t.to.client, t.to.clock + hit.offset);
        return after ? { parent: t.text, after: at, region } : { parent: t.text, after: null, before: at, region };
      }
      if (t.is === "gap") return { parent: t.text, after: t.after, region };
      if (t.is === "slot") return { parent: t.slot.parent, after: after ? t.slot.end : t.slot.start, slot: t.slot, region };
      const item = t.type._item;
      if (!item || !(item.parent instanceof Y.XmlFragment)) return null;
      return after ? { parent: item.parent, after: item.id, region } : { parent: item.parent, after: null, before: item.id, region };
    }
    const parent = s.parent as unknown;
    if (!(parent instanceof Y.ID)) return null;
    const hit = this.find(parent);
    if (!hit) return null;
    const { target: t, region } = hit.range;
    if (t.is === "node") return { parent: t.type, after: null, region };
    if (t.is === "slot") return { parent: t.slot.parent, after: t.slot.start, slot: t.slot, region };
    return null;
  }

  private replay(p: Prepared): void {
    // A client that has seen a repair knows every id of the region as deleted and
    // says so when it connects again: that is the repair, not the person. Somebody
    // who deletes a whole region in the moment it is moved looks the same; their
    // text comes back, which is the lesser evil.
    const gone = byClock(p.decoded.ds);
    const echoed = new Set(this.regions.filter((region) => region.ids.every((id) => covered(gone, id))));
    // A whole node deleted in what was nested too deep: more likely a browser
    // that cut it off than a person. The text stays.
    for (const { r } of this.deletedRanges(p.decoded.ds)) {
      if (r.region.deep && (r.target.is === "node" || r.target.is === "slot")) echoed.add(r.region);
    }
    const about: Y.ID[] = [];
    let open = p.decoded.structs.filter((s): s is Y.Item => s instanceof Y.Item && this.arrivedDead(s, p.before));
    for (const s of open) about.push(s.id);
    for (const [client, dels] of p.decoded.ds.clients) {
      if (this.ranges.has(client)) for (const d of dels) about.push(Y.createID(client, d.clock), Y.createID(d.len, 0));
    }
    this.as("late", about, () => {
      const touched = new Set<Branch>();
      // A struct may refer to one of another client further on.
      for (let progress = true; progress && open.length > 0; ) {
        progress = false;
        const rest: Y.Item[] = [];
        for (const s of open) {
          const known = p.before.get(s.id.client) ?? 0;
          const place = this.place(s, known);
          if (!place) {
            rest.push(s);
            continue;
          }
          this.region = place.region;
          this.replayOne(s, place, known, touched);
          progress = true;
        }
        open = rest;
      }
      for (const { r, from, to } of [...this.deletedRanges(p.decoded.ds)]) {
        if (!echoed.has(r.region)) this.replayDelete(r, from, to - from, touched);
      }
      for (const parent of touched) this.settle(parent);
    });
  }

  /** New in this update, and Yjs has thrown it away because its parent is deleted. */
  private arrivedDead(s: Y.Item, before: Map<number, number>): boolean {
    const end = s.id.clock + s.length;
    if (end <= (before.get(s.id.client) ?? 0) || end > Y.getState(this.doc.store, s.id.client)) return false;
    const now = Y.getItem(this.doc.store, Y.createID(s.id.client, end - 1)) as Y.Item | Y.GC;
    if (!(now instanceof Y.Item)) return true;
    if (!now.deleted) return false;
    const parent = now.parent;
    return parent instanceof Y.AbstractType && parent._item !== null && parent._item.deleted;
  }

  private replayOne(s: Y.Item, place: Place, known: number, touched: Set<Branch>): void {
    const { parent, slot } = place;
    const type = typeOf(s);
    const slotAt = (): Slot => ({ parent: parent as Branch, start: place.after, end: place.after });
    const put = <T extends Y.XmlElement | Y.XmlText>(into: Branch, el: T): T => {
      const left = place.before && this.item(place.before).left;
      this.insertAt(into, place.before ? (left ? lastId(left) : null) : place.after, el);
      // What ended here now ends behind the new node.
      for (let o = slot; o && (o.end === null ? place.after === null : place.after !== null && same(o.end, place.after)); o = o.outer) o.end = el._item!.id;
      touched.add(into);
      return el;
    };
    /** An inline thing needs a paragraph around it when its place is between blocks. */
    const line = (): Branch => {
      const into = parent as Branch;
      if (this.rule(into)?.kind === "text") return into;
      const p = put(into, new Y.XmlElement("paragraph"));
      delete place.before;
      place.after = null;
      return p;
    };

    if (s.parentSub !== null) {
      if (isElement(parent) && place.after === null && !place.before && typeof ruleOf(parent.nodeName)?.attrs[s.parentSub] === "string") {
        const value: unknown = s.content.getContent()[s.length - 1];
        if (typeof value === ruleOf(parent.nodeName)!.attrs[s.parentSub]) parent.setAttribute(s.parentSub, value as string);
      }
      return;
    }
    if (s.content instanceof Y.ContentString) {
      // Only the part that is new.
      const skip = Math.max(0, known - s.id.clock);
      const str = s.content.str.slice(skip);
      const id = Y.createID(s.id.client, s.id.clock + skip);
      let text: Y.XmlText;
      if (isText(parent)) text = parent;
      else {
        const into = line();
        text = into === parent ? put(into, new Y.XmlText()) : new Y.XmlText();
        if (into !== parent) into.insert(0, [text]);
      }
      if (text._item?.deleted) return;
      const to = this.insertText(text, isText(parent) ? place : { parent: text, after: null, region: place.region }, str);
      this.mapIds(id, str.length, { is: "chars", text, to });
      this.result.rescued += str.length;
      return;
    }
    if (isText(parent)) {
      // Formatting typed late is not kept (the text takes over that of its neighbour), but what follows refers to it.
      const left = place.before ? Y.getItemCleanStart(this.tr, place.before).left : null;
      const after = place.before ? left && lastId(left) : place.after;
      this.mapIds(s.id, s.length, { is: "gap", text: parent, after });
      return;
    }
    if (isText(type)) {
      const into = line();
      const text = into === parent ? put(into, new Y.XmlText()) : new Y.XmlText();
      if (into !== parent) into.insert(0, [text]);
      this.mapIds(s.id, s.length, { is: "node", type: text });
      return;
    }
    if (isElement(type)) {
      const rule = ruleOf(type.nodeName);
      if (rule?.kind === "leaf" && rule.inline) {
        const into = line();
        if (isCode(into)) this.mapIds(s.id, s.length, { is: "slot", slot: slotAt() });
        else this.mapIds(s.id, s.length, { is: "node", type: into === parent ? put(into, new Y.XmlElement(type.nodeName)) : (into.insert(0, [new Y.XmlElement(type.nodeName)]), into.get(0) as Y.XmlElement) });
        return;
      }
      if (rule && (rule.kind === "text" || rule.kind === "leaf")) {
        // Between blocks: when the place is inside a paragraph, behind it.
        let into = parent as Branch;
        if (this.rule(into)?.kind === "text") {
          place.after = into._item!.id;
          delete place.before;
          into = into._item!.parent as Branch;
        }
        this.mapIds(s.id, s.length, { is: "node", type: put(into, new Y.XmlElement(type.nodeName)) });
        return;
      }
      // A list, a quote or a newer node: its blocks go here, one after the other.
      const at = place.before ? this.before(this.item(place.before)) : place.after;
      this.mapIds(s.id, s.length, { is: "slot", slot: { parent: parent as Branch, start: at, end: at, ...(slot ? { outer: slot } : {}) } });
      return;
    }
    this.mapIds(s.id, s.length, { is: "slot", slot: slotAt() });
  }

  /**
   * Inserts characters exactly behind (or before) another one, which may be
   * deleted by now, and returns the id of the first. Not through `insert(index)`:
   * counting to every place would take minutes for a hostile update.
   */
  private insertText(text: Y.XmlText, place: Place, str: string): Y.ID {
    const right = place.before ? Y.getItemCleanStart(this.tr, place.before) : null;
    const left = right ? right.left : place.after ? Y.getItemCleanEnd(this.tr, this.doc.store, place.after) : null;
    const id = Y.createID(this.doc.clientID, Y.getState(this.doc.store, this.doc.clientID));
    const behind = right ?? (left ? left.right : text._start);
    new Y.Item(id, left, left && left.lastId, behind, behind && behind.id, text, null, new Y.ContentString(str)).integrate(this.tr, 0);
    forgetPositions(text);
    return id;
  }

  private replayDelete(r: Range, offset: number, len: number, touched: Set<Branch>): void {
    const t = r.target;
    if (t.is === "chars") {
      for (let at = offset; at < offset + len; ) {
        const id = Y.createID(t.to.client, t.to.clock + at);
        let n: Y.Item | Y.GC = this.item(id);
        const count = Math.min(n.id.clock + n.length - id.clock, offset + len - at);
        if (n instanceof Y.Item && !n.deleted && n.parent === t.text) {
          n = Y.getItemCleanStart(this.tr, id);
          if (n.length > count) n = Y.getItemCleanEnd(this.tr, this.doc.store, Y.createID(id.client, id.clock + count - 1));
          (n as Y.Item).delete(this.tr);
          forgetPositions(t.text);
        }
        at += count;
      }
      return;
    }
    if (t.is !== "node" || !isElement(t.type)) return;
    // A whole block or a mention was deleted: the block goes when nothing new is in it.
    const item = t.type._item;
    if (!item || item.deleted || !(item.parent instanceof Y.XmlFragment)) return;
    if (textOf(t.type) !== "" || kids(t.type).some((n) => isElement(typeOf(n)))) return;
    const parent: Branch = item.parent;
    item.delete(this.tr);
    touched.add(parent);
  }

  // --- depth ---

  /** The depth of a type in the page (the doc is 1); null when it is deleted or somewhere else. */
  private depthIn(type: AnyType): number | null {
    let depth = 1;
    let t: unknown = type;
    while (t !== this.root) {
      const item: Y.Item | null = t instanceof Y.AbstractType ? t._item : null;
      if (!item || item.deleted) return null;
      t = item.parent;
      depth += 1;
    }
    return depth;
  }

  /** The deepest nesting the document would have below the update's new nodes (waiting updates included). */
  private depthOf(decoded: Decoded): number {
    const structs: Struct[] = [...decoded.structs];
    const waiting = this.doc.store.pendingStructs;
    if (waiting) structs.push(...Y.decodeUpdateV2(waiting.update).structs);
    const byClient = new Map<number, Y.Item[]>();
    for (const s of structs) {
      if (!(s instanceof Y.Item)) continue;
      const list = byClient.get(s.id.client);
      if (list) list.push(s);
      else byClient.set(s.id.client, [s]);
    }
    for (const list of byClient.values()) list.sort((a, b) => a.id.clock - b.id.clock);
    const inUpdate = (id: Y.ID): Y.Item | null => {
      const list = byClient.get(id.client);
      if (!list) return null;
      let lo = 0;
      let hi = list.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const s = list[mid]!;
        if (id.clock < s.id.clock) hi = mid - 1;
        else if (id.clock >= s.id.clock + s.length) lo = mid + 1;
        else return s;
      }
      return null;
    };
    const depth = new Map<Y.Item, number>();
    const inStore = (id: Y.ID, below: boolean): number => {
      if (id.clock >= Y.getState(this.doc.store, id.client)) return 0;
      const n = Y.getItem(this.doc.store, id) as Y.Item | Y.GC;
      if (!(n instanceof Y.Item)) return 0;
      const type = below ? typeOf(n) : n.parent;
      return type instanceof Y.AbstractType ? (this.depthIn(type) ?? 0) : 0;
    };
    let deepest = 0;
    for (const start of byClient.values()) {
      for (const first of start) {
        // Follow the references to something known, then count on the way back.
        const path: Array<{ s: Y.Item; down: number }> = [];
        let s: Y.Item | null = first;
        let base = 0;
        while (s) {
          const seen = depth.get(s);
          if (seen !== undefined) {
            base = seen;
            break;
          }
          depth.set(s, 0); // also ends a circle (which Yjs never integrates)
          const sibling: Y.ID | null = s.origin ?? s.rightOrigin;
          const parent = s.parent as unknown;
          const ref = sibling ?? (parent instanceof Y.ID ? parent : null);
          path.push({ s, down: sibling ? 0 : 1 });
          if (!ref) {
            base = 0; // a root type: its children are at 1 + 0, close enough to 2
            break;
          }
          const next = inUpdate(ref);
          if (!next) {
            base = inStore(ref, !sibling);
            break;
          }
          s = next;
        }
        for (let i = path.length - 1; i >= 0; i--) {
          base += path[i]!.down;
          depth.set(path[i]!.s, base);
        }
        deepest = Math.max(deepest, base);
      }
    }
    return deepest;
  }
}

/** A text remembers places it was used at by index; changes to its items behind its back make them wrong. */
function forgetPositions(text: Y.XmlText): void {
  const { _searchMarker: markers } = text as unknown as { _searchMarker: unknown[] | null };
  if (markers) markers.length = 0;
}

function isInline(el: Y.XmlElement): boolean {
  const rule = ruleOf(el.nodeName);
  return rule?.kind === "leaf" && rule.inline;
}

function isCode(type: unknown): boolean {
  const rule = isElement(type) ? ruleOf(type.nodeName) : null;
  return rule?.kind === "text" && rule.code;
}

/** Levels below a node, counting the paragraph and text it must at least be able to hold. */
function height(el: Y.XmlElement): number {
  const rule = ruleOf(el.nodeName);
  let below = rule?.kind === "leaf" ? 0 : rule?.kind === "text" ? 1 : rule?.kind === "list" ? 3 : 2;
  for (const n of kids(el)) {
    const child = typeOf(n);
    if (isElement(child)) below = Math.max(below, 1 + height(child));
    else if (isText(child)) below = Math.max(below, 1);
  }
  return below;
}

/** True when a page nests deeper than HARD_DEPTH; walks without recursion. Such a page never comes from collab. */
export function nestsTooDeep(doc: Y.Doc, field = "default"): boolean {
  let level: unknown[] = [doc.getXmlFragment(field)];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > HARD_DEPTH) return true;
    level = level.flatMap((t) => (t instanceof Y.XmlFragment ? kids(t).map(typeOf) : []));
  }
  return false;
}

/** A text's content with only the marks that fit. */
function plainDelta(text: Y.XmlText, code: boolean): Array<{ insert: string; attributes: Record<string, unknown> }> {
  const out: Array<{ insert: string; attributes: Record<string, unknown> }> = [];
  for (const run of text.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
    const insert = textOf(run.insert);
    if (insert === "") continue;
    const attributes: Record<string, unknown> = {};
    for (const [attribute, value] of Object.entries(run.attributes ?? {})) {
      const name = markName(attribute);
      if (!code && isMark(name) && markValueFits(name, value)) attributes[name] = name === "link" ? { href: (value as { href: string }).href } : {};
    }
    out.push({ insert, attributes });
  }
  return out;
}

/** Bytes of a delete set as Yjs encodes it. */
function deleteSetSize(ds: Decoded["ds"]): number {
  const size = (n: number) => {
    let bytes = 1;
    for (; n > 0x7f; n = Math.floor(n / 128)) bytes += 1;
    return bytes;
  };
  let total = size(ds.clients.size);
  for (const [client, dels] of ds.clients) {
    total += size(client) + size(dels.length);
    for (const d of dels) total += size(d.clock) + size(d.len);
  }
  return total;
}

/** A delete set with each client's ranges in order. */
function byClock(ds: Decoded["ds"]): Map<number, Array<{ clock: number; len: number }>> {
  return new Map([...ds.clients].map(([client, dels]) => [client, [...dels].sort((a, b) => a.clock - b.clock)]));
}

function covered(ds: ReturnType<typeof byClock>, id: { client: number; clock: number; len: number }): boolean {
  const dels = ds.get(id.client);
  if (!dels) return false;
  let at = id.clock;
  for (let i = firstAfter(dels, at); i < dels.length && dels[i]!.clock <= at; i++) {
    at = dels[i]!.clock + dels[i]!.len;
    if (at >= id.clock + id.len) return true;
  }
  return false;
}

/** In a list sorted by clock: the first entry that ends after `clock`. */
function firstAfter(list: ReadonlyArray<{ clock: number; len: number }>, clock: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.clock + list[mid]!.len > clock) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
