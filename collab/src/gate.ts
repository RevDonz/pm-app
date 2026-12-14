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
 *
 * Nothing that passes may make Yjs keep a struct waiting (`pendingStructs`: its
 * retry crashed the process) or fail half way. Yjs looks at everything a struct
 * refers to, also when the struct is known already, and takes its parent from
 * those references, also when only its end is new.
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

export function inspectUpdate(doc: Y.Doc, update: Uint8Array, decoded: Decoded = Y.decodeUpdate(update), field = "default"): Verdict {
  try {
    return new Inspection(doc, decoded, sections(update), field).run();
  } catch (err) {
    if (err instanceof Stop) return err.verdict;
    throw err;
  }
}

/** The number of per-client sections the update says it has: its first varUint. */
function sections(update: Uint8Array): number {
  let n = 0;
  for (let i = 0, factor = 1; i < update.length; i++, factor *= 128) {
    n += (update[i]! & 0x7f) * factor;
    if (update[i]! < 0x80) break;
  }
  return n;
}

class Inspection {
  private readonly store: Y.Doc["store"];
  private readonly root: Y.XmlFragment;
  private readonly structs: Decoded["structs"];
  /** Each client's structs: one block without holes, from index `first` to `last`. */
  private readonly blocks = new Map<number, { first: number; last: number; end: number }>();
  private readonly places: Array<Place | undefined>;
  /** The home that a node offers to what is in it. */
  private readonly homes = new Map<unknown, Home>();

  constructor(
    doc: Y.Doc,
    private readonly decoded: Decoded,
    private readonly sectionCount: number,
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
    this.checkReferences();
    const created: Y.ID[] = [];
    const made: unknown[] = [];
    const used = new Set<Home>();
    for (let i = 0; i < this.structs.length; i++) {
      const s = this.structs[i]!;
      const state = this.state(s.id.client);
      if (!(s instanceof Y.Item) || s.id.clock + s.length <= state) continue;
      const place = this.placeOf(i);
      if (s.origin && s.rightOrigin) {
        const right = this.placeOfId(s.rightOrigin);
        if (place !== GONE && right !== GONE && !samePlace(right, place)) refuse("neighbours with different parents");
      }
      // Its beginning is known: the rest has to continue exactly there.
      if (s.id.clock < state && place !== GONE && !samePlace(this.known(Y.createID(s.id.client, state - 1)), place)) refuse("a change that continues somewhere else");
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
      } else {
        block.last = i;
        block.end = clock + s.length;
      }
    }
    // One section for each client, as Yjs writes it: of two it applies only the
    // last, while the structs read here are those of both.
    if (this.sectionCount !== this.blocks.size) refuse("a client twice");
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

  /**
   * Everything a struct refers to is there or comes with the update, is earlier
   * when it is the same client's, and nothing waits for itself over a circle.
   */
  private checkReferences(): void {
    for (const s of this.structs) {
      if (!(s instanceof Y.Item)) continue;
      for (const ref of refsOf(s)) {
        if (ref.client === s.id.client && ref.clock >= s.id.clock) refuse("it refers to itself");
        if (!this.arrives(ref.client, ref.clock)) gap();
      }
    }
    // Between the changes of one client there can be no circle.
    if (this.blocks.size < 2) return;
    const seen = new Uint8Array(this.structs.length); // 1: waits for what is above it, 2: done
    for (let first = 0; first < this.structs.length; first++) {
      const stack = [first];
      while (stack.length > 0) {
        const i = stack[stack.length - 1]!;
        if (seen[i]) {
          seen[i] = 2;
          stack.pop();
          continue;
        }
        seen[i] = 1;
        for (const next of this.waitsFor(i)) {
          if (seen[next] === 1) refuse("a circle");
          if (!seen[next]) stack.push(next);
        }
      }
    }
  }

  /** The new structs that Yjs applies before this one. */
  private waitsFor(i: number): number[] {
    const s = this.structs[i]!;
    const out: number[] = [];
    if (this.blocks.get(s.id.client)!.first < i) out.push(i - 1);
    if (s instanceof Y.Item) {
      for (const ref of refsOf(s)) if (ref.client !== s.id.client && ref.clock >= this.state(ref.client)) out.push(this.indexOf(ref));
    }
    return out;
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
    return id.clock < this.state(id.client) ? this.known(id) : this.placeOf(this.indexOf(id));
  }

  /**
   * Follows what Yjs derives a struct's place from (its left neighbour, else the
   * right one, else its parent) to something known, then comes back with the
   * answer. There is no circle: see checkReferences.
   */
  private placeOf(index: number): Place {
    const path: Array<{ i: number; s: Y.Item; sibling: boolean }> = [];
    let place: Place | undefined;
    let below: Y.Item | undefined; // the new struct that `place` belongs to
    for (let i = index; ; ) {
      const done = this.places[i];
      const s = this.structs[i]!;
      if (done || !(s instanceof Y.Item)) {
        place = done ?? GONE;
        below = s instanceof Y.Item ? s : undefined;
        break;
      }
      const neighbour = s.origin ?? s.rightOrigin;
      const ref = neighbour ?? ((s.parent as unknown) instanceof Y.ID ? (s.parent as unknown as Y.ID) : null);
      if (!ref) {
        place = this.places[i] = { home: ROOT, sub: s.parentSub };
        below = s;
        break;
      }
      if (ref.clock < this.state(ref.client)) {
        place = this.places[i] = neighbour ? this.known(ref) : this.inside(Y.getItem(this.store, ref) as Y.Item | Y.GC, null, s.parentSub);
        below = s;
        break;
      }
      path.push({ i, s, sibling: neighbour !== null });
      i = this.indexOf(ref);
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

/** What a struct names: Yjs wants all of it before it applies the struct. */
function refsOf(s: Y.Item): Y.ID[] {
  return [s.origin, s.rightOrigin, s.parent as unknown].filter((id): id is Y.ID => id instanceof Y.ID);
}

const samePlace = (a: Place, b: Place) => a.home === b.home && a.sub === b.sub;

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
