import * as Y from "yjs";
import { hasRoom, isMark, isPlain, isReserved, markValueFits, mayHold, ruleOf, TEXT } from "./schema.js";

/**
 * The gate: looks at an update BEFORE it is applied and refuses what our editor
 * can never send. Yjs never moves or renames a node, so whether a node may stand
 * in its parent is decided when it is made, by a client that sees that parent:
 * simultaneous edits cannot break it, and an honest client is never refused. (What
 * they can break — something has become empty — is mended in repair.ts.)
 *
 * Before, not after: once applied, browsers get a hostile node together with its
 * deletion and still trip over it, and Yjs overflows the stack when it deletes a
 * tree that is thousands deep.
 *
 * One pass over the update's structs, without recursion; what is in the document
 * already is looked up, never walked through.
 */

export type Decoded = ReturnType<typeof Y.decodeUpdate>;
export type Verdict =
  /** `created`: the new nodes that may not stay empty; `empty`: how many of them come without a child. */
  | { kind: "ok"; created: Y.ID[]; empty: number }
  /** It builds on changes we have not seen: to be tried again later, never to be applied (Yjs would keep it waiting). */
  | { kind: "gap" }
  /** `schema`: a node or mark we do not know, which a tab of a newer version sends as well. */
  | { kind: "refused"; reason: string; schema: boolean };

/** Where a struct stands: the node (or text) around it, that node's level (the doc is 1). */
type Home = { name: string; level: number; inCode: boolean };
type Place = { home: Home; sub: string | null };
const ROOT: Home = { name: "doc", level: 1, inCode: false };
/** Its parent is deleted and collected: Yjs throws it away on arrival. */
const GONE: Place = { home: { name: "", level: 0, inCode: false }, sub: null };

class Stop extends Error {
  constructor(readonly verdict: Verdict) {
    super();
  }
}
function refuse(reason: string, schema = false): never {
  throw new Stop({ kind: "refused", reason, schema });
}
function gap(): never {
  throw new Stop({ kind: "gap" });
}

export function inspectUpdate(doc: Y.Doc, decoded: Decoded, field = "default"): Verdict {
  try {
    return new Inspection(doc, decoded, field).run();
  } catch (err) {
    if (err instanceof Stop) return err.verdict;
    throw err;
  }
}

class Inspection {
  private readonly store: Y.Doc["store"];
  private readonly root: Y.XmlFragment;
  private readonly structs: Decoded["structs"];
  /** Each client's structs: one block without holes, from index `first` to `last`. */
  private readonly blocks = new Map<number, { first: number; last: number; end: number }>();
  private readonly places: Array<Place | "busy" | undefined>;
  /** The home that a node offers to what is in it. */
  private readonly homes = new Map<unknown, Home>();

  constructor(
    doc: Y.Doc,
    private readonly decoded: Decoded,
    private readonly field: string,
  ) {
    this.store = doc.store;
    this.root = doc.getXmlFragment(field);
    this.homes.set(this.root, ROOT);
    this.structs = decoded.structs;
    this.places = new Array(this.structs.length);
  }

  run(): Verdict {
    this.readBlocks();
    const created: Y.ID[] = [];
    const made: unknown[] = [];
    const used = new Set<Home>();
    for (let i = 0; i < this.structs.length; i++) {
      const s = this.structs[i]!;
      if (!(s instanceof Y.Item) || s.id.clock + s.length <= this.state(s.id.client)) continue;
      const place = this.placeOf(i);
      if (s.origin && s.rightOrigin && s.id.clock >= this.state(s.id.client)) {
        const right = this.placeOfId(s.rightOrigin);
        if (place !== GONE && right !== GONE && (right.home !== place.home || right.sub !== place.sub)) refuse("neighbours with different parents");
      }
      if (s.content instanceof Y.ContentDeleted) continue;
      const name = s.content instanceof Y.ContentType ? nameOf(s.content.type) : null;
      if (place !== GONE) this.check(s.content, name, place);
      if (name === null) continue;
      used.add(place.home);
      const kind = ruleOf(name)?.kind;
      if (kind !== "blocks" && kind !== "list") continue;
      created.push(s.id);
      made.push((s.content as Y.ContentType).type);
    }
    return { kind: "ok", created, empty: made.filter((type) => !used.has(this.homes.get(type)!)).length };
  }

  private state(client: number): number {
    return Y.getState(this.store, client);
  }

  /** Nothing is missing, and everything is written the way Yjs writes it. */
  private readBlocks(): void {
    let missing = false;
    for (const [i, s] of this.structs.entries()) {
      const { client, clock } = s.id;
      if (!(s.length > 0)) refuse("an empty struct");
      if (s instanceof Y.Skip) missing = true;
      if (s instanceof Y.Item && typeof (s.parent as unknown) === "string" && (s.parent as unknown) !== this.field) refuse("another root");
      const block = this.blocks.get(client);
      if (!block) {
        if (clock > this.state(client)) missing = true;
        this.blocks.set(client, { first: i, last: i, end: clock + s.length });
      } else if (block.last !== i - 1) refuse("a client twice");
      else {
        block.last = i;
        block.end = clock + s.length;
      }
    }
    if (missing) gap();
    for (const [client, deletions] of this.decoded.ds.clients) {
      for (const d of deletions) {
        if (!(d.len > 0)) refuse("an empty deletion");
        if (!this.arrives(client, d.clock + d.len - 1)) gap();
      }
    }
  }

  private arrives(client: number, clock: number): boolean {
    return clock < this.state(client) || clock < (this.blocks.get(client)?.end ?? 0);
  }

  /** The index of the new struct with this id. */
  private indexOf(id: Y.ID): number {
    let { first: lo, last: hi } = this.blocks.get(id.client)!;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.structs[mid]!.id.clock <= id.clock) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private placeOfId(id: Y.ID): Place {
    if (!this.arrives(id.client, id.clock)) gap();
    return id.clock < this.state(id.client) ? this.known(id) : this.placeOf(this.indexOf(id));
  }

  /** What Yjs derives a struct's place from: its left neighbour, else the right one (`sibling`), else its parent. */
  private reference(s: Y.Item): { id: Y.ID; sibling: boolean } | null {
    const state = this.state(s.id.client);
    // The first part of it is known: the rest follows that.
    if (s.id.clock < state) return { id: Y.createID(s.id.client, state - 1), sibling: true };
    for (const id of [s.origin, s.rightOrigin, s.parent as unknown]) {
      if (id instanceof Y.ID && id.client === s.id.client && id.clock >= s.id.clock) refuse("it refers to itself");
    }
    const sibling = s.origin ?? s.rightOrigin;
    if (sibling) return { id: sibling, sibling: true };
    return (s.parent as unknown) instanceof Y.ID ? { id: s.parent as unknown as Y.ID, sibling: false } : null;
  }

  /** Follows the references to something known, then comes back with the answer. */
  private placeOf(index: number): Place {
    const path: Array<{ i: number; s: Y.Item; sibling: boolean }> = [];
    let place: Place | undefined;
    let below: Y.Item | undefined; // the new struct that `place` belongs to
    for (let i = index; ; ) {
      const done = this.places[i];
      if (done === "busy") refuse("a circle");
      const s = this.structs[i]!;
      if (done || !(s instanceof Y.Item)) {
        place = (done as Place | undefined) ?? GONE;
        below = s instanceof Y.Item ? s : undefined;
        break;
      }
      const ref = this.reference(s);
      if (!ref) {
        place = this.places[i] = { home: ROOT, sub: s.parentSub };
        below = s;
        break;
      }
      if (!this.arrives(ref.id.client, ref.id.clock)) gap();
      if (ref.id.clock < this.state(ref.id.client)) {
        place = this.places[i] = ref.sibling ? this.known(ref.id) : this.inside(Y.getItem(this.store, ref.id) as Y.Item | Y.GC, null, s.parentSub);
        below = s;
        break;
      }
      this.places[i] = "busy";
      path.push({ i, s, sibling: ref.sibling });
      i = this.indexOf(ref.id);
    }
    for (let at = path.length - 1; at >= 0; at--) {
      const { i, s, sibling } = path[at]!;
      if (!sibling) place = place === GONE || !below ? GONE : this.inside(below, place!, s.parentSub);
      this.places[i] = place!;
      below = s;
    }
    return place!;
  }

  /** The place of something the document has. */
  private known(id: Y.ID): Place {
    const item = Y.getItem(this.store, id) as Y.Item | Y.GC;
    if (!(item instanceof Y.Item) || !(item.parent instanceof Y.AbstractType)) return GONE;
    return { home: this.homeIn(item.parent), sub: item.parentSub };
  }

  /** The place of a child of `parent`; `place` is the parent's own when the update brings it. */
  private inside(parent: Y.Item | Y.GC, place: Place | null, sub: string | null): Place {
    if (!(parent instanceof Y.Item) || parent.content instanceof Y.ContentDeleted) return GONE;
    if (!(parent.content instanceof Y.ContentType)) return refuse("a child of something that is no node");
    const type = parent.content.type;
    let home = this.homes.get(type);
    if (!home && place) this.homes.set(type, (home = offered(nameOf(type), place.home)));
    return { home: home ?? this.homeIn(type), sub };
  }

  /** The home a type of the document offers; only its ancestors are looked at. */
  private homeIn(type: Y.AbstractType<unknown>): Home {
    const path: Array<Y.AbstractType<unknown>> = [];
    let t = type;
    while (!this.homes.has(t)) {
      path.push(t);
      if (!t._item || !(t._item.parent instanceof Y.AbstractType)) return refuse("another root");
      t = t._item.parent;
    }
    let home = this.homes.get(t)!;
    for (const at of path.reverse()) this.homes.set(at, (home = offered(nameOf(at), home)));
    return home;
  }

  private check(content: Y.Item["content"], name: string | null, { home, sub }: Place): void {
    if (sub !== null) {
      const fits = home !== ROOT && home.name !== TEXT && content instanceof Y.ContentAny && content.arr.every(isPlain);
      if (!fits) refuse("an attribute that is no plain value");
    } else if (name !== null) {
      if (home.name === TEXT || !mayHold(home.name, name)) refuse(`${label(name)} in ${label(home.name)}`);
      if (name !== TEXT && !hasRoom(name, home.level + 1)) refuse("nested too deep");
    } else if (content instanceof Y.ContentFormat) {
      if (!isMark(content.key)) refuse("an unknown mark", true);
      const off = (content.value as unknown) === null;
      if (home.name !== TEXT || (!off && (home.inCode || !markValueFits(content.key, content.value)))) refuse(`a mark that does not fit: ${content.key}`);
    } else if (!(content instanceof Y.ContentString) || home.name !== TEXT) refuse("content that is no text");
  }
}

function offered(name: string, around: Home): Home {
  const rule = ruleOf(around.name);
  return { name, level: around.level + 1, inCode: name === TEXT && rule?.kind === "text" && rule.code };
}

/** The name of a type that an editor makes; everything else is refused, whatever happens to it later. */
function nameOf(type: Y.AbstractType<unknown>): string {
  if (type instanceof Y.XmlText) return TEXT;
  if (!(type instanceof Y.XmlElement)) return refuse("a type no editor makes");
  if (isReserved(type.nodeName)) refuse("a reserved node name");
  if (!ruleOf(type.nodeName)) refuse("an unknown node", true);
  return type.nodeName;
}

const label = (name: string) => (name === TEXT ? "text" : name);
