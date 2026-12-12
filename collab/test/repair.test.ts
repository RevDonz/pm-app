import { updateYFragment, yDocToProsemirrorJSON } from "y-prosemirror";
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { pageContent } from "../src/content.js";
import { HARD_DEPTH, nestsTooDeep } from "../src/repair.js";
import { chars, copyOf, docOf, el, json, innermost, misfit, p, page, prune, random, Room, schema, sorted, str, txt } from "./ydoc.js";

/** One client's change on top of `room`, as the update it would send. */
function change(room: Room, edit: (root: Y.XmlFragment, doc: Y.Doc) => void): { client: Y.Doc; update: Uint8Array } {
  const client = copyOf(room.doc);
  let update: Uint8Array = new Uint8Array([0, 0]);
  client.on("update", (u: Uint8Array) => (update = u));
  client.transact(() => edit(page(client), client));
  return { client, update };
}

describe("repair: ordinary edits", () => {
  test("bold merged into a code block: the mark goes, the block and its text stay", () => {
    const room = new Room(docOf(p(txt("before")), el("codeBlock", { language: "go" }, txt("func main()"))));
    const { client, update } = change(room, (root) => ((root.get(1) as Y.XmlElement).get(0) as Y.XmlText).format(0, 4, { bold: {} }));
    const out = room.apply(update)!;
    expect(room.total).toMatchObject({ fixed: 1, moved: 0 });
    expect(json(room.doc).content![1]).toEqual({ type: "codeBlock", attrs: { language: "go" }, content: [{ type: "text", text: "func main()" }] });
    Y.applyUpdate(client, out);
    expect(misfit(client)).toBeNull();
    expect(Y.encodeStateVector(client)).toEqual(Y.encodeStateVector(room.doc));
  });

  test("two people each delete one item: the empty list goes; an item added at that moment comes back as a paragraph in its place", () => {
    const room = new Room(docOf(p(txt("a")), el("bulletList", {}, el("listItem", {}, p(txt("one"))), el("listItem", {}, p(txt("two")))), p(txt("z"))));
    const list = (root: Y.XmlFragment) => root.get(1) as Y.XmlElement;
    const first = change(room, (root) => list(root).delete(0, 1));
    const second = change(room, (root) => list(root).delete(1, 1));
    const third = change(room, (root) => list(root).insert(1, [el("listItem", {}, p(txt("new item")))]));
    const fourth = change(room, (root) => list(root).push([el("listItem", {}, p(txt("last")))]));
    const outs = [first, second, third, fourth].map((c) => room.apply(c.update)!);
    expect(room.total.moved).toBe(0);
    expect(json(room.doc).content!.map((n) => [n.type, n.content?.[0]?.text])).toEqual([
      ["paragraph", "a"],
      ["paragraph", "new item"],
      ["paragraph", "last"],
      ["paragraph", "z"],
    ]);
    for (const c of [first, second, third, fourth]) {
      for (const o of outs) Y.applyUpdate(c.client, o);
      expect(json(c.client)).toEqual(json(room.doc));
    }
  });

  test("an item or a quote that lost its paragraph gets an empty one; nothing else changes", () => {
    const room = new Room(docOf(el("blockquote", {}, p(txt("q1")), p(txt("q2"))), el("taskList", {}, el("taskItem", { checked: true }, p(txt("t")), el("codeBlock", {}, txt("c"))))));
    room.apply(change(room, (root) => (root.get(0) as Y.XmlElement).delete(0, 1)).update);
    room.apply(change(room, (root) => (root.get(0) as Y.XmlElement).delete(0, 1)).update);
    room.apply(change(room, (root) => ((root.get(1) as Y.XmlElement).get(0) as Y.XmlElement).delete(0, 1)).update);
    expect(json(room.doc).content).toEqual([
      { type: "blockquote", content: [{ type: "paragraph" }] },
      { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph" }, { type: "codeBlock", content: [{ type: "text", text: "c" }] }] }] },
    ]);
    expect(room.total.moved).toBe(0);
  });

  test("a page that fits is not touched, live or on load", () => {
    const doc = docOf(
      el("heading", { level: 2 }, txt("Title"), el("mention", { id: "x" })),
      p(txt("a", { bold: {}, link: { href: "https://a.b" } }), el("hardBreak"), txt("b")),
      p(),
      el("orderedList", { start: 3 }, el("listItem", {}, p(), el("bulletList", {}, el("listItem", {}, p(txt("deep"))))) ),
      el("horizontalRule"),
    );
    const before = Y.encodeStateAsUpdate(doc);
    const room = new Room(doc).load();
    expect(room.total).toEqual({ fixed: 0, moved: 0, rescued: 0, bytes: 0 });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    room.apply(change(room, (root) => root.push([p(txt("more"))])).update);
    expect(room.total.bytes).toBe(0);
  });

  test("undo of one person, and positions in the text, survive a repair of somebody else's change", () => {
    const room = new Room(docOf(p(txt("hello")), el("codeBlock", {}, txt("code"))));
    const me = copyOf(room.doc);
    const undo = new Y.UndoManager(page(me), { trackedOrigins: new Set(["me"]) });
    const mine = (page(me).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    let last: Uint8Array = new Uint8Array();
    me.on("update", (u: Uint8Array) => (last = u));
    me.transact(() => mine.insert(5, " world"), "me");
    room.apply(last);
    const cursor = Y.createRelativePositionFromTypeIndex(mine, 7);
    const other = change(room, (root) => {
      ((root.get(1) as Y.XmlElement).get(0) as Y.XmlText).format(0, 4, { italic: {} });
      root.insert(0, [txt("at the root") as unknown as Y.XmlElement]);
    });
    Y.applyUpdate(me, room.apply(other.update)!);
    expect(misfit(me)).toBeNull();
    expect(Y.createAbsolutePositionFromRelativePosition(cursor, me)!.index).toBe(7);
    undo.undo();
    room.apply(last);
    expect(chars(room.doc)).toBe("at the roothellocode");
  });
});

const deep = (n: number, name = "blockquote", inner: Y.XmlElement = p(txt("X"))) => {
  let e = inner;
  for (let i = 0; i < n; i++) e = name === "blockquote" ? el(name, {}, e) : el("bulletList", {}, el("listItem", {}, p(), e));
  return e;
};
/** The same without recursion. */
const nest = (into: Y.XmlFragment, n: number) => {
  for (let i = 0; i < n; i++) {
    const e = el("blockquote");
    into.insert(0, [e]);
    into = e;
  }
};
const embed = (v: unknown) => {
  const t = new Y.XmlText();
  t.insertEmbed(0, v as object);
  return t;
};

/** Shapes no editor writes. [what, how, the text that must stay] */
const HOSTILE: Array<[string, () => unknown[], string]> = [
  ["text at the root", () => [txt("X", { bold: {} })], "X"],
  ["a map at the root", () => [new Y.Map()], ""],
  ["a hook at the root", () => [new Y.XmlHook("h")], ""],
  ["an array at the root", () => [new Y.Array()], ""],
  ["plain Y.Text at the root", () => [new Y.Text("X")], "X"],
  ["a map in a paragraph", () => [p(txt("X"), new Y.Map())], "X"],
  ["a hook in a paragraph", () => [p(new Y.XmlHook("h"), txt("X"))], "X"],
  ["a fragment in a paragraph", () => [p(new Y.XmlFragment(), txt("X"))], "X"],
  ["a map in an unknown node", () => [el("callout", {}, new Y.Map(), p(txt("X")))], "X"],
  ["an element called text", () => [el("text", {}, txt("X"))], "X"],
  ["an element called text in a paragraph", () => [p(el("text", {}, txt("X")), txt("Y"))], "XY"],
  ["an element called text in code", () => [el("codeBlock", {}, el("text"), txt("X"))], "X"],
  ["an element called doc", () => [el("doc", {}, p(txt("X")))], "X"],
  ["an element called doc in an unknown node", () => [el("callout", {}, el("doc", {}, p(txt("X"))))], "X"],
  ["a BigInt attribute", () => [el("heading", { level: 10n }, txt("X"))], "X"],
  ["a map as attribute", () => [el("heading", { level: new Y.Map() }, txt("X"))], "X"],
  ["object attributes", () => [el("taskList", {}, el("taskItem", { checked: { toString: 1 } }, p(txt("X")))), el("codeBlock", { language: { toJSON: 1 } }, txt("Y"))], "XY"],
  ["NaN and Infinity", () => [el("heading", { level: NaN }, txt("X")), el("orderedList", { start: Infinity }, el("listItem", {}, p(txt("Y"))))], "XY"],
  ["a BigInt on an unknown node", () => [el("callout", { tone: 1n }, p(txt("X")))], "X"],
  ["embeds", () => [p(embed({ a: 1 })), p(embed(new Y.Map()), txt("X"))], "X"],
  ["text in an embed (which no editor ever showed)", () => [p(embed(new Y.XmlText("E")), txt("X"))], "X"],
  ["a mark twice", () => [p(txt("X", { bold: {}, "bold--aaaaaaaa": {}, "bold--bbbbbbbb": {} }))], "X"],
  ["12,000 junk marks", () => [p(txt("X", Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`bold--${String(i).padStart(8, "0")}`, {}]))))], "X"],
  ["12,000 marks of no known name", () => [p(txt("X", Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`m${i}`, {}]))))], "X"],
  ["two links", () => [p(txt("X", { link: { href: "https://a.b" }, "link--aaaaaaaa": { href: "https://c.d" } }))], "X"],
  ["a link without a string", () => [p(txt("X", { link: { href: {} } }), txt("Y", { link: {} }))], "XY"],
  ["an object in a mark", () => [p(txt("X", { bold: { a: { b: 1 } }, link: { href: "https://a.b", x: [] } }))], "X"],
  ["a paragraph in a paragraph", () => [p(txt("X"), p(txt("Y")), txt("Z"))], "XZY"],
  ["a list in a heading", () => [el("heading", {}, el("bulletList", {}, el("listItem", {}, p(txt("X")))), txt("Y"))], "YX"],
  ["a stray item", () => [el("listItem", {}, p(txt("X")), p(txt("Y")))], "XY"],
  ["paragraphs and text in a list", () => [el("bulletList", {}, p(txt("X")), txt("Y"), el("listItem", {}, p(txt("Z"))), el("taskItem", {}, p(txt("W"))))], "XYZW"],
  ["an empty list", () => [el("orderedList")], ""],
  ["empty items", () => [el("taskList", {}, el("taskItem"), el("taskItem", {}, el("heading", {}, txt("X"))))], "X"],
  ["an empty quote", () => [el("blockquote")], ""],
  ["inline nodes between blocks", () => [el("blockquote", {}, txt("X"), el("hardBreak"), txt("Y"), p(txt("Z")))], "XYZ"],
  ["content in a rule", () => [el("horizontalRule", {}, p(txt("X")))], "X"],
  ["content in a break and a mention", () => [p(el("hardBreak", {}, txt("X")), el("mention", { id: "m" }, txt("Y")))], "XY"],
  ["a break and a mention in code", () => [el("codeBlock", {}, txt("X"), el("hardBreak"), el("mention", { id: "m" }), txt("Y", { bold: {} }))], "X\n@Y"],
  ["62 quotes", () => [deep(62)], "X"],
  ["100 quotes", () => [deep(100)], "X"],
  ["100 lists", () => [deep(100, "list")], "X"],
  ["200 unknown nodes", () => [(() => { let e = p(txt("X")); for (let i = 0; i < 200; i++) e = el(`n${i}`, {}, e); return e; })()], "X"],
  ["deep with large text", () => [deep(120, "blockquote", p(txt("x".repeat(500_000))))], "x".repeat(500_000)],
  ["200 unknown nodes in a paragraph", () => [p((() => { let e = el("i", {}, txt("X")); for (let i = 0; i < 200; i++) e = el("i", {}, e); return e; })())], "X"],
];

describe("repair: hostile shapes", () => {
  test.each(HOSTILE)("%s: repaired before anybody sees it, live and on load; the text stays", (_what, make, text) => {
    const live = new Room(docOf(p(txt("["))));
    const { client, update } = change(live, (root) => root.push([...(make() as Y.XmlElement[]), p(txt("]"))]));
    const colleague = copyOf(live.doc);
    const out = live.apply(update)!;
    expect(out).not.toBeNull();
    Y.applyUpdate(colleague, out);
    Y.applyUpdate(client, out);
    const unknownStays = /unknown/.test(_what) && !/200/.test(_what); // a newer version's node is left alone while people are connected
    for (const d of [live.doc, colleague, client]) {
      if (unknownStays) expect(misfit(d)).toBe("unknown callout");
      else if (!/200 unknown/.test(_what)) expect(misfit(d)).toBeNull();
      expect(chars(d)).toBe(`[${text}]`);
      expect(() => JSON.stringify(json(d))).not.toThrow();
    }
    // Nothing left to do: no loop.
    const again = live.repair.load("again");
    if (!/unknown/.test(_what)) expect(again).toMatchObject({ fixed: 0, moved: 0 });

    const raw = docOf(p(txt("[")), ...make(), p(txt("]")));
    const loaded = new Room(raw).load();
    expect(misfit(raw)).toBeNull();
    expect(chars(raw)).toBe(`[${text}]`);
    expect(loaded.repair.load("again")).toMatchObject({ fixed: 0, moved: 0, bytes: 0 });
  });

  test("only the part that is too deep is flattened", () => {
    const room = new Room(docOf(deep(40, "list"))).load();
    let depth = 0;
    for (let n = json(room.doc); n.content?.length; n = n.content.at(-1)!) depth += 1;
    expect(depth).toBeGreaterThan(54);
    expect(depth).toBeLessThan(64);
    expect(misfit(room.doc)).toBeNull();
  });

  test(`nesting deeper than ${HARD_DEPTH} is refused before it is applied, also when it comes in parts`, () => {
    const room = new Room(docOf(p(txt("a"))));
    const before = Y.encodeStateAsUpdate(room.doc);
    expect(room.apply(change(room, (root) => nest(root, 3_000)).update)).toBeNull();
    expect(Y.encodeStateAsUpdate(room.doc)).toEqual(before);

    // Later nodes first: Yjs keeps them waiting; the missing part would complete them.
    const client = copyOf(room.doc);
    const updates: Uint8Array[] = [];
    client.on("update", (u: Uint8Array) => updates.push(u));
    nest(page(client), 400);
    const [first, ...rest] = updates;
    expect(room.apply(Y.mergeUpdates(rest.slice(0, 200)))).not.toBeNull();
    expect(room.apply(Y.mergeUpdates(rest.slice(200)))).toBeNull();
    expect(room.apply(first!)).not.toBeNull(); // 201 levels: flattened
    expect(misfit(room.doc)).toBeNull();
  });

  test("deep trees are refused at every depth up to 100,000, live and from the database, before Yjs could delete one", () => {
    for (const n of [257, 5_000, 100_000]) {
      const doc = docOf(p(txt("a")));
      const room = new Room(doc);
      const client = copyOf(doc);
      let update: Uint8Array = new Uint8Array();
      client.on("update", (u: Uint8Array) => (update = u));
      client.transact(() => nest(page(client), n));
      expect(room.apply(update), String(n)).toBeNull();
      expect(nestsTooDeep(client), String(n)).toBe(true);
    }
    const fine = docOf(deep(200));
    expect(nestsTooDeep(fine)).toBe(false);
    new Room(fine).load();
    expect(misfit(fine)).toBeNull();
    expect(chars(fine)).toBe("X");
  });

  test("the depth trap: text typed inside 61 prepared quotes survives a browser that cuts off what is too deep", () => {
    for (const merged of [false, true]) {
      const room = new Room(docOf(p()));
      const attack = change(room, (root) => {
        root.delete(0, 1);
        root.insert(0, [deep(61, "blockquote", p())]);
      });
      room.apply(attack.update);
      expect(misfit(room.doc)).toBeNull();
      const [anna, budi] = [copyOf(room.doc), copyOf(room.doc)];
      const sent: Uint8Array[] = [];
      anna.on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && sent.push(u));
      // Anna types there and adds two quotes around a second paragraph.
      anna.transact(() => {
        const at = innermost(anna);
        at.insert(0, [txt("typed ")]);
        (at.parent as Y.XmlElement).push([deep(2, "blockquote", p(txt("by Anna")))]);
      });
      prune(anna); // a change of somebody else arrived before collab's answer
      expect(chars(anna)).toBe("typed ");
      const back = (merged ? [Y.mergeUpdates(sent)] : sent).map((u) => room.apply(u)!);
      expect(sorted(chars(room.doc)), `merged ${merged}`).toBe(sorted("typed by Anna"));
      expect(misfit(room.doc)).toBeNull();
      for (const d of [anna, budi]) {
        for (const u of back) {
          Y.applyUpdate(d, u, "server");
          prune(d);
        }
        // Both connect again, with everything they know.
        room.apply(Y.encodeStateAsUpdate(d, Y.encodeStateVector(room.doc)));
        Y.applyUpdate(d, Y.encodeStateAsUpdate(room.doc), "server");
        prune(d);
        expect(json(d)).toEqual(json(room.doc));
      }
      expect(sorted(chars(room.doc)), `merged ${merged}`).toBe(sorted("typed by Anna"));
    }
  });

  test("a newer version's nodes become text on load only; unknown marks go at once", () => {
    const make = () => docOf(el("callout", { tone: "warn" }, p(txt("one")), el("columns", {}, el("column", {}, el("heading", { level: 2 }, txt("two"))))), p(txt("a "), el("emoji", {}, txt(":)")), txt(" b", { glow: {}, bold: {} })));
    const live = new Room(make());
    live.apply(change(live, (root) => root.push([p(txt("x"))])).update);
    expect(live.total).toMatchObject({ fixed: 0, moved: 0 });
    live.apply(change(live, (root) => root.push([el("columns", {}, p(txt("new node", { glow: {} })))])).update);
    expect(live.total).toMatchObject({ fixed: 1, moved: 0 });
    expect((page(live.doc).toArray() as Y.XmlElement[]).map((e) => e.nodeName)).toEqual(["callout", "paragraph", "paragraph", "columns"]);
    const room = new Room(make()).load();
    expect(json(room.doc).content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "one" }] },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "two" }] },
      { type: "paragraph", content: [{ type: "text", text: "a " }, { type: "text", text: ":)" }, { type: "text", text: " b", marks: [{ type: "bold" }] }] },
    ]);
  });
});

describe("repair: the same everywhere", () => {
  test("two processes, or one before and after a restart, make the same repair: merged, nothing is doubled", () => {
    const broken = docOf(txt("root"), el("callout", {}, p(txt("in "), txt("callout"))), deep(90), el("bulletList"), el("codeBlock", {}, txt("c", { bold: {} })), el("blockquote"), p(p(txt("pp"))));
    const a = new Room(copyOf(broken)).load();
    const b = new Room(copyOf(broken)).load();
    expect(Y.encodeStateAsUpdate(a.doc)).toEqual(Y.encodeStateAsUpdate(b.doc));
    // Each gets the other's, and something typed in the meantime.
    const typed = change(a, (root) => ((root.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "T"));
    a.apply(typed.update);
    a.apply(Y.encodeStateAsUpdate(b.doc));
    b.apply(Y.encodeStateAsUpdate(a.doc));
    expect(json(a.doc)).toEqual(json(b.doc));
    expect(chars(a.doc)).toBe("Trootin calloutXcpp");
    expect(a.repair.load("again").bytes).toBe(0);
  });

  test("typing goes on where a text at the root was emptied before it was moved", () => {
    const room = new Room(docOf(p(txt("a"))));
    const tab = copyOf(room.doc);
    const sent: Uint8Array[] = [];
    tab.on("update", (u: Uint8Array) => sent.push(u));
    const t = txt("x");
    tab.transact(() => {
      page(tab).push([t as unknown as Y.XmlElement]);
      t.delete(0, 1);
    });
    t.insert(0, "y"); // refers to the deleted x
    for (const u of sent) room.apply(u);
    expect(chars(room.doc)).toBe("ay");
    expect(misfit(room.doc)).toBeNull();
  });

  test("a client that has seen the repair and connects again does not delete the moved text", () => {
    const room = new Room(docOf(el("callout", {}, p(txt("keep me")))));
    const tab = copyOf(room.doc);
    room.load();
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc));
    expect(chars(tab)).toBe("keep me");
    room.apply(Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room.doc)));
    expect(chars(room.doc)).toBe("keep me");
  });
});

// --- randomised: nothing lost, nothing doubled ---

/** Characters that are used once each. */
function fresh(): () => string {
  let n = 0x4e00;
  return () => String.fromCharCode(n++);
}
const textsIn = (doc: Y.Doc): Y.XmlText[] => {
  const out: Y.XmlText[] = [];
  const walk = (t: Y.XmlFragment) => {
    for (const k of t.toArray() as unknown[]) {
      if (k instanceof Y.XmlText) out.push(k);
      else if (k instanceof Y.XmlFragment) walk(k);
    }
  };
  walk(page(doc));
  return out;
};

/** A page of a newer version and of broken shapes, full of text. */
function wildPage(r: ReturnType<typeof random>, char: () => string): Y.Doc {
  const word = () => txt(Array.from({ length: r.int(5) }, char).join(""), r.chance(0.2) ? { bold: {} } : r.chance(0.1) ? { glow: {} } : {});
  const inline = () => Array.from({ length: 1 + r.int(3) }, () => (r.chance(0.2) ? el(r.pick(["emoji", "hardBreak", "mention"])) : r.chance(0.15) ? el("badge", {}, word()) : word()));
  const block = (depth: number): Y.XmlElement => {
    if (depth > 3 || r.chance(0.4)) return el(r.pick(["paragraph", "paragraph", "heading", "codeBlock"]), {}, ...inline());
    const kids = Array.from({ length: r.int(4) }, () => block(depth + 1));
    const name = r.pick(["callout", "callout", "column", "blockquote", "bulletList", "listItem", "taskList"]);
    if (r.chance(0.2)) kids.push(word() as unknown as Y.XmlElement);
    return el(name, {}, ...kids);
  };
  return docOf(p(word()), ...Array.from({ length: 2 + r.int(4) }, () => (r.chance(0.1) ? word() : block(0))), p(word()));
}

const SEEDS = Number(process.env.REPAIR_SEEDS ?? 300);

describe("repair: randomised concurrent edits", () => {
  test(`tabs with unsent edits (typing, deleting, Enter) come back after a load repair: exactly the characters a page without repair would have (${SEEDS} seeds)`, () => {
    let rescued = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = random(seed);
      const char = fresh();
      const start = wildPage(r, char);
      const room = new Room(copyOf(start));
      const plain = copyOf(start); // the same edits, never repaired
      const tabs = [0, 1, 2].map(() => copyOf(start));
      const sv = Y.encodeStateVector(start);
      for (const tab of tabs) {
        for (let i = 0; i < 1 + r.int(8); i++) {
          tab.transact(() => {
            const t = r.pick(textsIn(tab));
            if (!t) return;
            const at = r.int(t.length + 1);
            const what = r.int(10);
            if (what < 6) t.insert(at, Array.from({ length: 1 + r.int(3) }, char).join(""), r.chance(0.1) ? { italic: {} } : undefined);
            else if (what < 8) t.delete(at, Math.min(r.int(3), t.length - at));
            else {
              // Enter: the rest of the text goes to a new block behind this one.
              const block = t.parent as Y.XmlElement;
              const into = block.parent as Y.XmlFragment;
              if (!into || !(block instanceof Y.XmlElement)) return;
              const tail = str(t).slice(at);
              t.delete(at, t.length - at);
              into.insertAfter(block, [el("paragraph", {}, txt(tail + char()))]);
            }
          });
        }
      }
      room.load();
      for (const tab of tabs) {
        const update = Y.encodeStateAsUpdate(tab, sv);
        Y.applyUpdate(plain, update);
        room.apply(update);
        if (r.chance(0.3)) room.apply(update); // delivered twice
      }
      expect(sorted(chars(room.doc).replace(/[\n@]/g, "")), `seed ${seed}`).toBe(sorted(chars(plain)));
      expect(misfit(room.doc), `seed ${seed}`).toBeNull();
      rescued += room.total.rescued;
      for (const tab of tabs) {
        Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc));
        expect(json(tab), `seed ${seed}`).toEqual(json(room.doc));
      }
    }
    expect(rescued).toBeGreaterThan(SEEDS); // the test does reach the case it is about
  });

  test(`three people type and delete while one sends broken shapes, with delays and reconnects: every character once, every deleted one gone (${SEEDS} seeds)`, () => {
    let moved = 0;
    let rescued = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = random(seed * 7919);
      const char = fresh();
      const start = wildPage(r, char);
      const alive = new Set([...chars(start)]);
      const room = new Room(copyOf(start));
      type Tab = { doc: Y.Doc; out: Uint8Array[]; inbox: Uint8Array[]; online: boolean; crossed: boolean };
      const tabs: Tab[] = [0, 1, 2].map(() => {
        const tab: Tab = { doc: copyOf(start), out: [], inbox: [], online: true, crossed: false };
        tab.doc.on("update", (u: Uint8Array, origin: unknown) => {
          if (origin !== "server" && tab.online) tab.out.push(u);
        });
        return tab;
      });
      room.load();
      const reconnect = (tab: Tab) => {
        tab.online = true;
        tab.crossed = false;
        tab.out = [];
        tab.inbox = [];
        const up = Y.encodeStateAsUpdate(tab.doc, Y.encodeStateVector(room.doc));
        const down = Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(tab.doc));
        send(up);
        tab.inbox.unshift(down);
      };
      const send = (update: Uint8Array) => {
        const out = room.apply(update)!;
        for (const t of tabs) if (t.online) t.inbox.push(out);
      };
      tabs.forEach(reconnect); // collab has just restarted
      for (let step = 0; step < 60; step++) {
        const tab = r.pick(tabs);
        const what = r.int(20);
        if (what < 8) {
          const t = r.pick(textsIn(tab.doc));
          if (!t) continue;
          const s = Array.from({ length: 1 + r.int(2) }, char).join("");
          t.insert(r.int(t.length + 1), s);
          for (const c of s) alive.add(c);
        } else if (what < 10) {
          const t = r.pick(textsIn(tab.doc));
          if (!t || t.length === 0) continue;
          const at = r.int(t.length);
          const gone = str(t).slice(at, at + 1 + r.int(2));
          t.delete(at, gone.length);
          for (const c of gone) alive.delete(c);
        } else if (what < 12) {
          const s = char();
          const root = page(tab.doc);
          const shape = r.pick([() => txt(s), () => p(p(txt(s))), () => el("listItem", {}, p(txt(s))), () => el("text", {}, txt(s)), () => el("bulletList", {}, p(txt(s))), () => deep(70, "blockquote", p(txt(s))), () => p(txt(s), new Y.Map()), () => el("codeBlock", {}, txt(s, { bold: {} }), el("hardBreak"))]);
          root.insert(r.int(root.length + 1), [shape() as Y.XmlElement]);
          alive.add(s);
        } else if (what < 15) {
          const u = tab.out.shift();
          if (u && tab.online) send(u);
        } else if (what < 18) {
          const u = tab.inbox.shift();
          if (tab.out.length > 0) tab.crossed = true;
          if (u) Y.applyUpdate(tab.doc, u, "server");
        } else if (tab.online && (!tab.crossed || tab.out.length === 0)) {
          // Not while own changes are under way and the repair has already arrived: if the
          // connection breaks in just that moment, the tab has forgotten them (see repair.ts).
          tab.online = false;
          tab.inbox = [];
        }
        else if (!tab.online) reconnect(tab);
      }
      for (let round = 0; round < 3; round++) {
        for (const tab of tabs) {
          for (const u of tab.out.splice(0)) if (tab.online) send(u);
          reconnect(tab);
        }
        for (const tab of tabs) for (const u of tab.inbox.splice(0)) Y.applyUpdate(tab.doc, u, "server");
      }
      const left = sorted(chars(room.doc).replace(/[\n@]/g, ""));
      expect(left, `seed ${seed}`).toBe(sorted([...alive].join("")));
      expect(misfit(room.doc), `seed ${seed}`).toBeNull();
      for (const tab of tabs) expect(json(tab.doc), `seed ${seed}`).toEqual(json(room.doc));
      moved += room.total.moved;
      rescued += room.total.rescued;
    }
    expect(moved).toBeGreaterThan(SEEDS);
    expect(rescued).toBeGreaterThan(SEEDS);
  }, 120_000);

  test(`ordinary editors (lists, quotes, code, marks, split, join) never need a moving repair, and a repair never changes a character (${SEEDS} seeds)`, () => {
    let fixed = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = random(seed * 104_729);
      const char = fresh();
      const start = docOf(p(txt("ab")), el("bulletList", {}, el("listItem", {}, p(txt("cd"))), el("listItem", {}, p(txt("ef")))), el("codeBlock", {}, txt("gh")), el("blockquote", {}, p(txt("ij"))), el("taskList", {}, el("taskItem", { checked: false }, p(txt("kl")))));
      const room = new Room(copyOf(start)).load();
      const tabs = [0, 1, 2].map(() => ({ doc: copyOf(start), inbox: [] as Uint8Array[], out: [] as Uint8Array[] }));
      for (const tab of tabs) tab.doc.on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && tab.out.push(u));
      const deliver = (tab: (typeof tabs)[number]) => {
        const u = tab.out.shift();
        if (!u) return;
        const plain = copyOf(room.doc);
        Y.applyUpdate(plain, u);
        const out = room.apply(u)!;
        expect(chars(room.doc), `seed ${seed}`).toBe(chars(plain));
        expect(misfit(room.doc), `seed ${seed}`).toBeNull();
        for (const t of tabs) t.inbox.push(out);
      };
      for (let step = 0; step < 40; step++) {
        const tab = r.pick(tabs);
        const what = r.int(10);
        if (what < 5) ordinaryEdit(tab.doc, r, char);
        else if (what < 8) deliver(tab);
        else for (const u of tab.inbox.splice(0, 1 + r.int(3))) Y.applyUpdate(tab.doc, u, "server");
      }
      while (tabs.some((t) => t.out.length + t.inbox.length > 0)) {
        for (const tab of tabs) {
          while (tab.out.length > 0) deliver(tab);
          for (const u of tab.inbox.splice(0)) Y.applyUpdate(tab.doc, u, "server");
        }
      }
      // Without marks: with or without a repair, Yjs sometimes shows a mark in one
      // replica and not in another that holds the very same items.
      for (const tab of tabs) expect(noMarks(tab.doc), `seed ${seed}`).toEqual(noMarks(room.doc));
      expect(room.total.moved, `seed ${seed}`).toBe(0);
      fixed += room.total.fixed;
    }
    expect(fixed).toBeGreaterThan(0);
  }, 120_000);
});

const noMarks = (doc: Y.Doc): string => {
  const join = (n: N): unknown => (n.content ? { ...n, content: n.content.some((c) => c.type === "text") ? n.content.map((c) => c.text ?? c.type).join("") : n.content.map(join) } : n);
  return JSON.stringify(join(json(doc) as N));
};

type N = { type: string; attrs?: Record<string, unknown>; content?: N[]; text?: string; marks?: unknown[] };

/** One change by an editor: a new valid ProseMirror document, written the way y-prosemirror writes it. */
function ordinaryEdit(doc: Y.Doc, r: ReturnType<typeof random>, char: () => string): void {
  if (misfit(doc)) return; // the editor is locked until the repair arrives
  const root = structuredClone(json(doc)) as N;
  const blocks: Array<{ list: N[]; i: number; n: N; parent: N }> = [];
  const walk = (parent: N) => parent.content?.forEach((n, i) => {
    if (n.type === "text") return;
    blocks.push({ list: parent.content!, i, n, parent });
    walk(n);
  });
  walk(root);
  const textblocks = blocks.filter((b) => ["paragraph", "heading", "codeBlock"].includes(b.n.type));
  const b = r.pick(textblocks);
  if (!b) return;
  const textOf = (n: N) => (n.content ?? []).map((t) => t.text ?? "").join("");
  const set = (n: N, s: string) => (s ? (n.content = [{ type: "text", text: s }]) : delete n.content);
  switch (r.int(11)) {
    case 0:
    case 1: {
      const s = textOf(b.n);
      const at = r.int(s.length + 1);
      set(b.n, s.slice(0, at) + char() + s.slice(at));
      break;
    }
    case 2:
      if (b.n.type !== "codeBlock") for (const t of b.n.content ?? []) t.marks = [{ type: r.pick(["bold", "italic", "code"]) }];
      break;
    case 3:
      b.n.type = b.n.type === "codeBlock" ? "paragraph" : "codeBlock";
      for (const t of b.n.content ?? []) delete t.marks;
      break;
    case 4:
      b.list[b.i] = { type: "blockquote", content: [b.n] };
      break;
    case 5:
      b.list[b.i] = { type: "bulletList", content: [{ type: "listItem", content: [b.n] }] };
      break;
    case 6: {
      const s = textOf(b.n);
      const at = r.int(s.length + 1);
      set(b.n, s.slice(0, at));
      const rest: N = { type: "paragraph" };
      set(rest, s.slice(at));
      b.list.splice(b.i + 1, 0, rest);
      break;
    }
    case 7: {
      const prev = b.list[b.i - 1];
      if (prev?.type === "paragraph" && b.n.type === "paragraph") {
        set(prev, textOf(prev) + textOf(b.n));
        b.list.splice(b.i, 1);
      }
      break;
    }
    case 8:
    case 9: {
      const any = r.pick(blocks);
      any.list.splice(any.i, 1);
      break;
    }
    default: {
      const quote = blocks.find((x) => x.n.type === "blockquote");
      if (quote) quote.list.splice(quote.i, 1, ...quote.n.content!);
    }
  }
  let node;
  try {
    node = schema.nodeFromJSON(root);
    node.check();
  } catch {
    return; // not something an editor could do
  }
  doc.transact(() => updateYFragment(doc, page(doc), node, { mapping: new Map(), isOMark: new Map() }));
}

describe("the content sent to Go", () => {
  test("is what y-prosemirror gives for a page that fits", () => {
    const doc = docOf(
      el("heading", { level: 2 }, txt("T"), el("mention", { id: "x" }), el("hardBreak")),
      p(txt("a", { link: { href: "https://a.b" }, bold: {} }), txt("b")),
      el("taskList", {}, el("taskItem", { checked: true }, p(txt("c")))),
      el("codeBlock", { language: "go" }, txt("x := 1\n")),
      p(),
    );
    const theirs = JSON.parse(JSON.stringify(yDocToProsemirrorJSON(doc, "default")).replaceAll('"attrs":{},', "").replaceAll(',"attrs":{}', "")) as unknown;
    expect(pageContent(doc).content).toEqual(theirs);
    expect(pageContent(doc).nodes).toBe(15);
  });

  test("is JSON for every hostile document, repaired or not", () => {
    for (const [what, make, text] of HOSTILE) {
      const { content } = pageContent(docOf(...make()));
      const out = JSON.stringify(content);
      expect(out.length, what).toBeGreaterThan(0);
      let depth = 0;
      for (let level: N[] = [content as N]; level.length > 0; level = level.flatMap((n) => n.content ?? [])) depth += 1;
      expect(depth, what).toBeLessThanOrEqual(64);
      void text;
    }
  });
});
