import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { inspectUpdate, type Verdict } from "../src/gate.js";
import { applyAndFill } from "../src/repair.js";
import { MAX_DOC_STATE_BYTES } from "../src/limits.js";
import { attacks, sameOrigin } from "./attacks.js";
import { varUint } from "./helpers.js";
import { copyOf, docOf, edit, el, misfit, p, page, random, Room, textIn, txt } from "./ydoc.js";

const MUTATIONS_FROM = Number(process.env.MUTATIONS_FROM ?? 1);
const MUTATIONS = Number(process.env.MUTATIONS ?? 3_000);


const inspect = (doc: Y.Doc, update: Uint8Array): Verdict => inspectUpdate(doc, update);
const HELLO = () => docOf(p(txt("hello")));
/** The state of a whole document as an update for an empty one. */
const whole = (...kids: unknown[]) => inspect(new Y.Doc(), Y.encodeStateAsUpdate(docOf(...kids)));
const quotes = (n: number, inner: Y.XmlElement) => {
  let e = inner;
  for (let i = 0; i < n; i++) e = el("blockquote", {}, e);
  return e;
};

describe("the gate", () => {
  test.each(attacks())("%s: refused", (_what, make, schema = false) => {
    const doc = HELLO();
    const before = Y.encodeStateAsUpdate(doc);
    expect(inspect(doc, make(copyOf(doc)))).toMatchObject({ kind: "refused", schema });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before); // it only looks
    expect([...doc.share.keys()]).toEqual(["default"]);
  });

  test("everything the editor makes is let in, with the nodes that may not stay empty", () => {
    const item = (...inside: unknown[]) => el("listItem", {}, p(txt("i")), ...inside);
    const verdict = whole(
      el("heading", { level: 2 }, txt("Title"), el("mention", { id: "x" })),
      p(txt("a", { bold: {}, link: { href: "https://a.b" } }), el("hardBreak"), txt("b", { italic: {}, strike: {}, code: {} })),
      el("orderedList", { start: 3 }, item(el("bulletList", {}, item()), el("codeBlock", { language: "go" }, txt("func")))),
      el("taskList", {}, el("taskItem", { checked: true }, p())),
      el("blockquote", {}, p(), el("horizontalRule"), el("heading", { level: 1 })),
      el("horizontalRule"),
    );
    expect(verdict.kind).toBe("ok");
    const ok = verdict as Extract<Verdict, { kind: "ok" }>;
    expect(ok.created).toHaveLength(7); // 3 lists, 3 items, 1 quote
    expect(ok.empty).toBe(0);
    expect(whole(el("blockquote"), el("bulletList", {}, el("listItem")), el("blockquote", {}, p()))).toMatchObject({ kind: "ok", empty: 2 });
    // Undo keeps what was replaced: several old values of an attribute arrive as one struct.
    const tab = docOf(el("heading", { level: 1 }, txt("h")));
    new Y.UndoManager(page(tab), { trackedOrigins: new Set([null]), captureTimeout: 0 });
    for (const level of [2, 3, 1, 2]) edit(tab, (root) => (root.get(0) as Y.XmlElement).setAttribute("level", level as unknown as string));
    const all = Y.encodeStateAsUpdate(tab);
    expect(Y.decodeUpdate(all).structs.some((s) => s instanceof Y.Item && s.content instanceof Y.ContentAny && s.length > 1)).toBe(true);
    expect(inspect(new Y.Doc(), all).kind).toBe("ok");
    // Again: everything is known.
    const doc = docOf(p(txt("x")));
    expect(inspect(doc, Y.encodeStateAsUpdate(doc))).toEqual({ kind: "ok", created: [], empty: 0 });
  });

  test("depth: as deep as Go takes a text (level 64), never a place where the next text would be refused", () => {
    expect(whole(quotes(61, p(txt("x")))).kind).toBe("ok"); // doc 1, quotes 2–62, paragraph 63, text 64
    expect(whole(quotes(61, p())).kind).toBe("ok");
    expect(whole(quotes(62, p())).kind).toBe("refused");
    expect(whole(quotes(60, el("bulletList", {}, el("listItem", {}, p()))))).toMatchObject({ kind: "refused", reason: "nested too deep" });
    expect(whole(quotes(59, el("bulletList", {}, el("listItem", {}, p())))).kind).toBe("ok");
    // Level by level, on what the document has.
    const doc = docOf(quotes(60, p(txt("x"))));
    const at = (d: Y.Doc) => {
      let e = page(d).get(0) as Y.XmlElement;
      while (e.get(0) instanceof Y.XmlElement && (e.get(0) as Y.XmlElement).nodeName === "blockquote") e = e.get(0) as Y.XmlElement;
      return e;
    };
    expect(inspect(doc, edit(copyOf(doc), () => undefined)).kind).toBe("ok");
    const tab = copyOf(doc);
    expect(inspect(doc, edit(tab, () => at(tab).push([quotes(1, p())]))).kind).toBe("ok");
    const other = copyOf(doc);
    expect(inspect(doc, edit(other, () => at(other).push([quotes(2, p())])))).toMatchObject({ kind: "refused", reason: "nested too deep" });
  });

  test("a change that builds on a missing one is a gap, whatever is missing: text, a node, deletions", () => {
    const doc = HELLO();
    const tab = copyOf(doc);
    const first = edit(tab, (root) => {
      textIn(tab).insert(5, "!");
      root.push([p(txt("new"))]);
    });
    const typed = edit(tab, () => textIn(tab).insert(6, "?"));
    const deeper = edit(tab, (root) => ((root.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "a "));
    const deleted = edit(tab, (root) => root.delete(1, 1));
    for (const u of [typed, deeper, deleted, Y.mergeUpdates([typed, deleted])]) expect(inspect(doc, u)).toEqual({ kind: "gap" });
    expect(inspect(doc, Y.mergeUpdates([first, typed, deeper, deleted])).kind).toBe("ok");
    const room = new Room(doc);
    for (const u of [first, typed, deeper, deleted]) expect(room.apply(u)).not.toBeNull();
    expect(doc.store.pendingStructs).toBeNull();
    expect(doc.store.pendingDs).toBeNull();
  });

  test("a change that is known already still may not wait for something: Yjs looks at what it refers to", () => {
    const doc = HELLO();
    const first = (page(doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    // "h" again, this time behind a change that nobody has made.
    const { client, clock } = first._start!.id;
    const update = Uint8Array.from([1, 1, ...varUint(client), ...varUint(clock), 0x84, 77, 5, 1, "h".charCodeAt(0), 0]);
    expect(inspect(doc, update)).toEqual({ kind: "gap" });
  });

  test("a change that arrives twice, the second time joined to what followed it, is let in", () => {
    const doc = HELLO();
    const tab = copyOf(doc);
    const room = new Room(doc);
    const quote = () => page(tab).get(page(tab).length - 1) as Y.XmlElement;
    const sent = [
      edit(tab, (root) => {
        textIn(tab).insert(5, " one");
        root.push([el("blockquote", {}, p(txt("a")))]);
      }),
      edit(tab, () => {
        textIn(tab).insert(9, " two");
        quote().push([p(txt("b"))]);
      }),
    ];
    expect(room.apply(sent[0]!)).not.toBeNull();
    expect(room.apply(Y.mergeUpdates(sent))).not.toBeNull();
    // Also when what it is in has been deleted and collected meanwhile.
    room.apply(edit(copyOf(doc), (root) => root.delete(0, root.length)));
    const late = edit(tab, () => textIn(tab).insert(13, " three"));
    expect(room.apply(Y.mergeUpdates([...sent, late]))).not.toBeNull();
    expect(room.refused).toEqual([]);
    expect(doc.store.pendingStructs).toBeNull();
    expect(misfit(doc)).toBeNull();
  });

  test("what hangs on something that was deleted meanwhile is let in (it dies on arrival), but not a hostile type", () => {
    const doc = docOf(p(txt("a")), el("blockquote", {}, p(txt("b"))));
    const tab = copyOf(doc);
    const room = new Room(doc);
    room.apply(edit(copyOf(doc), (root) => root.delete(1, 1)));
    const quote = page(tab).get(1) as Y.XmlElement;
    const typed = edit(tab, () => {
      ((quote.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, " more", { bold: {} });
      quote.push([el("bulletList", {}, el("listItem", {}, p(txt("c"))))]);
    });
    expect(inspect(doc, typed).kind).toBe("ok");
    expect(inspect(doc, edit(tab, () => quote.push([new Y.Map() as unknown as Y.XmlElement])))).toMatchObject({ kind: "gap" });
    room.apply(typed);
    expect(inspect(doc, edit(tab, () => quote.push([new Y.Map() as unknown as Y.XmlElement]))).kind).not.toBe("ok");
    expect(room.refused).toEqual([]);
    expect(page(doc).length).toBe(1);
  });

  test(`honest updates with bytes changed at random: whatever the gate lets in can be applied, fits and waits for nothing (${MUTATIONS} seeds from ${MUTATIONS_FROM})`, () => {
    const start = docOf(p(txt("hello"), el("hardBreak"), txt("you", { bold: {} })), el("bulletList", {}, el("listItem", {}, p(txt("a"))), el("listItem", {}, p(txt("b")))), el("codeBlock", { language: "go" }, txt("c")));
    start.clientID = 3;
    const state = Y.encodeStateAsUpdate(start);
    const first = (d: Y.Doc) => (page(d).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const edits: Array<(d: Y.Doc) => void> = [
      (d) => first(d).insert(2, "xyz", { italic: {} }),
      (d) => first(d).delete(1, 3),
      (d) => first(d).format(0, 4, { link: { href: "https://a.b" } }),
      (d) => page(d).insert(1, [el("blockquote", {}, p(txt("q"))), el("heading", { level: 2 }, txt("h"))]),
      (d) => (page(d).get(1) as Y.XmlElement).insert(1, [el("listItem", {}, p(txt("n"), el("mention", { id: "m" })))]),
      (d) => (page(d).get(2) as Y.XmlElement).setAttribute("language", "js"),
    ];
    const count = { malformed: 0, refused: 0, gap: 0, ok: 0 };
    for (let seed = MUTATIONS_FROM; seed < MUTATIONS_FROM + MUTATIONS; seed++) {
      const r = random(seed);
      const doc = copyOf(start);
      doc.clientID = 4;
      const tab = copyOf(start);
      tab.clientID = r.pick([1, 2, 9]);
      const update = Uint8Array.from(Y.mergeUpdates(Array.from({ length: 1 + r.int(2) }, () => edit(tab, () => r.pick(edits)(tab)))));
      for (let n = 1 + r.int(3); n > 0; n--) update[r.int(update.length)] = r.chance(0.7) ? r.int(12) : r.int(256);
      let decoded;
      try {
        decoded = Y.decodeUpdate(update);
      } catch {
        count.malformed += 1;
        continue;
      }
      const verdict = inspectUpdate(doc, update, decoded);
      count[verdict.kind] += 1;
      if (verdict.kind !== "ok") continue;
      const at = `seed ${seed}: ${String(update)}`;
      expect(() => applyAndFill(doc, update, verdict.created, "x"), at).not.toThrow();
      expect(misfit(doc), at).toBeNull();
      expect([doc.store.pendingStructs, doc.store.pendingDs], at).toEqual([null, null]);
      expect([...doc.share.keys()], at).toEqual(["default"]);
      // And it is what a browser gets.
      const browser = new Y.Doc();
      Y.applyUpdate(browser, state);
      Y.applyUpdate(browser, Y.mergeUpdates([update, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(browser))]));
      expect(misfit(browser), at).toBeNull();
    }
    for (const [kind, n] of Object.entries(count)) expect(n, kind).toBeGreaterThan(MUTATIONS / 100);
  }, 60_000 + MUTATIONS * 5);

  test("Go's 200,000 nodes need no limit of their own: the smallest node takes more than 2 MiB / 200,000", () => {
    for (const make of [(): unknown => new Y.XmlText("a"), () => new Y.XmlElement("mention")]) {
      const doc = new Y.Doc();
      doc.clientID = 1;
      const inside = p();
      edit(doc, (root) => root.push([inside]));
      edit(doc, () => inside.push(Array.from({ length: 50_000 }, make) as Y.XmlElement[]));
      expect(Y.encodeStateAsUpdate(doc).byteLength / 50_000).toBeGreaterThan(MAX_DOC_STATE_BYTES / 200_000);
    }
  });

  test("the cost grows with the update, not with the page", () => {
    const big = docOf(...Array.from({ length: 20_000 }, () => p(txt("x".repeat(80)))));
    const tab = copyOf(big);
    const time = (doc: Y.Doc, u: Uint8Array, kind = "ok") => {
      const decoded = Y.decodeUpdate(u);
      const start = performance.now();
      expect(inspectUpdate(doc, u, decoded).kind).toBe(kind);
      return performance.now() - start;
    };
    const keys = Array.from({ length: 50 }, (_, i) => edit(tab, (root) => ((root.get(10_000) as Y.XmlElement).get(0) as Y.XmlText).insert(i, "k")));
    const room = new Room(big);
    let total = 0;
    for (const u of keys) {
      total += time(big, u);
      room.apply(u);
    }
    expect(total / keys.length).toBeLessThan(20); // 0.02 ms; the machine may be busy
    // About as many structs as a 1 MiB message holds.
    const many = new Y.Doc();
    const paragraphs = edit(many, (root) => root.push(Array.from({ length: 60_000 }, () => p())));
    expect(time(new Y.Doc(), paragraphs)).toBeLessThan(8_000);
    const doc = HELLO();
    expect(time(doc, sameOrigin((page(doc).get(0) as Y.XmlElement)._item!.id, 80_000))).toBeLessThan(8_000);
    const backwards = edit(new Y.Doc(), (root) => {
      const t = txt("");
      root.push([p(t)]);
      for (let i = 0; i < 60_000; i++) t.insert(0, "a");
    });
    expect(time(new Y.Doc(), backwards)).toBeLessThan(8_000);
  }, 60_000);
});
