import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap";
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { pageContent, textOf } from "../src/content.js";
import { FILL_BYTES, HARD_DEPTH, nestsTooDeep, normalizePage } from "../src/repair.js";
import { chars, copyOf, docOf, edit, el, json, misfit, p, page, Room, textIn, txt } from "./ydoc.js";

const item = (...inside: unknown[]) => el("listItem", {}, ...inside);
const node = (doc: Y.Doc, ...path: number[]) => path.reduce((at: Y.XmlFragment, i) => at.get(i) as Y.XmlElement, page(doc)) as Y.XmlElement;
/** Each edits the page as it is now; their changes arrive one after the other. */
function atOnce(room: Room, ...edits: Array<(doc: Y.Doc) => void>): Y.Doc[] {
  const tabs = edits.map(() => copyOf(room.doc));
  const sent = tabs.map((tab, i) => edit(tab, () => edits[i]!(tab)));
  const answers = sent.map((u) => room.apply(u)!);
  for (const tab of tabs) for (const a of answers) Y.applyUpdate(tab, a);
  return tabs;
}

describe("what simultaneous edits leave empty is filled", () => {
  const cases: Array<[string, () => Y.Doc, Array<(d: Y.Doc) => void>, unknown]> = [
    ["the page", () => docOf(p(txt("a")), p(txt("b"))), [(d) => page(d).delete(0, 1), (d) => page(d).delete(1, 1)], [{ type: "paragraph" }]],
    [
      "a list",
      () => docOf(el("bulletList", {}, item(p(txt("a"))), item(p(txt("b")))), p(txt("z"))),
      [(d) => node(d, 0).delete(0, 1), (d) => node(d, 0).delete(1, 1)],
      [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] }, { type: "paragraph", content: [{ type: "text", text: "z" }] }],
    ],
    ["a quote", () => docOf(el("blockquote", {}, p(txt("a")), p(txt("b")))), [(d) => node(d, 0).delete(0, 1), (d) => node(d, 0).delete(1, 1)], [{ type: "blockquote", content: [{ type: "paragraph" }] }]],
    [
      "an item whose first paragraph went while another got the rest",
      () => docOf(el("taskList", {}, el("taskItem", { checked: true }, p(txt("a")), p(txt("b"))))),
      [(d) => node(d, 0, 0).delete(0, 1), (d) => (node(d, 0, 0).delete(1, 1), node(d, 0, 0).push([el("codeBlock", {}, txt("c"))]))],
      [{ type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph" }, { type: "codeBlock", content: [{ type: "text", text: "c" }] }] }] }],
    ],
  ];
  test.each(cases)("%s, in the same message; everybody ends up with the same page", (_what, make, edits, want) => {
    const room = new Room(make());
    const tabs = atOnce(room, ...edits);
    expect(json(room.doc).content).toEqual(want);
    expect(room.filled).toBe(1);
    expect(room.refused).toEqual([]);
    for (const tab of tabs) expect(json(tab)).toEqual(json(room.doc));
    // The same in another process that got the changes in another order: merged, nothing is there twice.
    const other = new Room(make());
    Y.applyUpdate(other.doc, Y.encodeStateAsUpdate(make())); // not related: another page
    const copy = new Room(copyOf(room.doc));
    copy.apply(Y.encodeStateAsUpdate(tabs[0]!));
    expect(json(copy.doc)).toEqual(json(room.doc));
    expect(copy.filled).toBe(0);
  });

  // Without one, two people who start to type in the new line each make their own, and y-tiptap joins the two by rewriting them (3b T22b).
  test.each(cases)("%s: the new paragraph holds an empty text, one for everybody", (_what, make, edits) => {
    const room = new Room(make());
    const tabs = atOnce(room, ...edits);
    for (const doc of [room.doc, ...tabs]) {
      const empty = [...page(doc).createTreeWalker((t) => t instanceof Y.XmlElement && t.nodeName === "paragraph" && textOf(t) === "")] as Y.XmlElement[];
      expect(empty.map((block) => block.toArray().map((kid) => kid.constructor))).toEqual([[Y.XmlText]]);
    }
  });

  test("two processes fill the same place: their states merge into one node", () => {
    const start = docOf(p(txt("a")), p(txt("b")));
    const [first, second] = [copyOf(start), copyOf(start)];
    const u = [edit(first, (root) => root.delete(0, 1)), edit(second, (root) => root.delete(1, 1))];
    const [one, two] = [new Room(copyOf(start)), new Room(copyOf(start))];
    u.forEach((x) => one.apply(x));
    [...u].reverse().forEach((x) => two.apply(x));
    one.apply(Y.encodeStateAsUpdate(two.doc));
    expect(json(one.doc).content).toEqual([{ type: "paragraph" }]);
    // And again after somebody deleted what was filled in.
    one.apply(edit(copyOf(one.doc), (root) => root.delete(0, 1)));
    expect(json(one.doc).content).toEqual([{ type: "paragraph" }]);
    expect(one.filled).toBe(2);
  });

  test("a repair takes no more room than is reckoned for it", () => {
    const kinds = [el("orderedList"), el("taskList", {}, el("taskItem")), el("blockquote")];
    for (const k of kinds) {
      const room = new Room(docOf(...Array.from({ length: 20_000 }, () => p())));
      const before = Y.encodeStateAsUpdate(room.doc).byteLength;
      const update = edit(copyOf(room.doc), (root) => root.insert(1, Array.from({ length: 2_000 }, () => k.clone())));
      room.apply(update);
      expect(room.filled).toBe(2_000);
      expect((Y.encodeStateAsUpdate(room.doc).byteLength - before - update.byteLength) / 2_000).toBeLessThan(FILL_BYTES);
    }
  });

  test("undo brings an item back after two people emptied the list, and takes nothing else away", () => {
    const room = new Room(docOf(p(txt("above")), el("bulletList", {}, item(p(txt("a"))), item(p(txt("b"))))));
    const tab = copyOf(room.doc);
    const undo = new Y.UndoManager(page(tab), { trackedOrigins: new Set(["me"]), captureTimeout: 0 });
    let sent: Uint8Array = new Uint8Array();
    tab.on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && (sent = u));
    tab.transact(() => textIn(tab).insert(0, "1 "), "me");
    Y.applyUpdate(tab, room.apply(sent)!, "server");
    tab.transact(() => node(tab, 1).delete(0, 1), "me");
    const other = edit(copyOf(room.doc), (root) => (root.get(1) as Y.XmlElement).delete(1, 1));
    for (const u of [sent, other]) Y.applyUpdate(tab, room.apply(u)!, "server");
    expect(chars(tab)).toBe("1 above");
    undo.undo();
    room.apply(sent);
    expect(chars(room.doc)).toBe("1 abovea");
    expect(misfit(room.doc)).toBeNull();
  });

  test("what fits is left alone: a page nobody has written on, and one with everything in it", () => {
    const blank = new Y.Doc();
    expect(normalizePage(blank, "load")).toEqual({ converted: 0, filled: 0 });
    expect(page(blank).length).toBe(0);
    const doc = docOf(
      el("heading", { level: 2 }, txt("Title"), el("mention", { id: "x" })),
      p(txt("a", { bold: {}, link: { href: "https://a.b" } }), el("hardBreak"), txt("b")),
      p(),
      el("orderedList", { start: 3 }, item(p(), el("bulletList", {}, item(p(txt("deep")))))),
      el("horizontalRule"),
    );
    const before = Y.encodeStateAsUpdate(doc);
    expect(normalizePage(doc, "load")).toEqual({ converted: 0, filled: 0 });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });
});

const embed = (v: unknown) => {
  const t = new Y.XmlText();
  t.insertEmbed(0, v as object);
  return t;
};
const within = (n: number, name: string, inner: unknown) => {
  let e = inner;
  for (let i = 0; i < n; i++) e = el(name, {}, e);
  return e;
};
const text = (s: string) => ({ type: "paragraph", content: [{ type: "text", text: s }] });
/** Stored pages of another version, or broken ones. [what, the page, what it becomes] */
const STORED: Array<[string, () => unknown[], unknown[]]> = [
  ["an unknown block with blocks", () => [p(txt("a")), el("callout", { tone: "warn" }, el("heading", { level: 2 }, txt("one")), p(txt("two", { bold: {} }), txt("!"))), p(txt("b"))], [text("a"), text("one"), text("two!"), text("b")]],
  ["nested unknown blocks", () => [el("columns", {}, el("column", {}, p(txt("l"))), el("column", {}, el("bulletList", {}, item(p(txt("r1"))), item(p(txt("r2"))))))], [text("l"), text("r1"), text("r2")]],
  ["an unknown block with text", () => [el("iframe", { src: "x" }, txt("kept"))], [text("kept")]],
  ["an unknown block without text", () => [el("image", { src: "x" }), p(txt("a"))], [text("a")]],
  ["nothing but that", () => [el("image", { src: "x" })], [{ type: "paragraph" }]],
  ["an unknown node in a paragraph", () => [p(txt("a "), el("emoji", {}, txt(":)")), el("image"))], [text("a :)")]],
  ["… at its start", () => [p(el("emoji", {}, txt(":)")), txt(" b"))], [{ type: "paragraph", content: [{ type: "text", text: ":)" }, { type: "text", text: " b" }] }]],
  ["a break in an unknown block", () => [el("note", {}, p(txt("a"), el("hardBreak"), txt("b")))], [text("a"), text("b")]],
  ["an unknown item in a list", () => [el("bulletList", {}, item(p(txt("a"))), el("toggleItem", {}, p(txt("b")), p(txt("c"))))], [{ type: "bulletList", content: [{ type: "listItem", content: [text("a")] }, { type: "listItem", content: [text("b"), text("c")] }] }]],
  ["unknown marks", () => [p(txt("a", { glow: {}, bold: {}, "bold--abcdefgh": {} }))], [{ type: "paragraph", content: [{ type: "text", text: "a", marks: [{ type: "bold" }] }] }]],
  ["marks in code", () => [el("codeBlock", {}, txt("a", { bold: {} }))], [{ type: "codeBlock", content: [{ type: "text", text: "a" }] }]],
  ["text at the root", () => [txt("a"), p(txt("b"))], [text("a"), text("b")]],
  ["maps, arrays, hooks", () => [new Y.Map(), new Y.Array(), new Y.XmlHook("h"), p(txt("a"), new Y.Map())], [text("a")]],
  ["nodes called text and doc", () => [el("text", {}, txt("a")), el("doc", {}, p(txt("b")))], [text("a"), text("b")]],
  ["values that are not plain", () => [el("heading", { level: 10n }, txt("a")), el("taskList", {}, el("taskItem", { checked: { toJSON: 1 } }, p(txt("b")))), el("heading", { level: new Y.Map() }, txt("c"))], [{ type: "heading", content: [{ type: "text", text: "a" }] }, { type: "taskList", content: [{ type: "taskItem", content: [text("b")] }] }, { type: "heading", content: [{ type: "text", text: "c" }] }]],
  ["embeds", () => [p(txt("a"), embed({ a: 1 }), embed(new Y.Map()))], [text("a")]],
  ["blocks in a paragraph", () => [p(txt("a"), p(txt("b")))], [text("ab")]],
  ["content in a rule", () => [el("horizontalRule", {}, p(txt("a")))], [text("a")]],
  ["200 levels of quotes", () => [within(200, "blockquote", p(txt("a")))], [JSON.parse(JSON.stringify(json(docOf(within(61, "blockquote", p(txt("a"))))))).content[0]]],
  ["200 levels of unknown nodes", () => [within(200, "box", p(txt("a")))], [text("a")]],
  ["empty nodes", () => [el("blockquote"), el("bulletList"), el("taskList", {}, el("taskItem"))], [{ type: "blockquote", content: [{ type: "paragraph" }] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] }, { type: "taskList", content: [{ type: "taskItem", content: [{ type: "paragraph" }] }] }]],
];

describe("a stored page of another version or a broken one", () => {
  test.each(STORED)("%s: fits afterwards, with its text", (_what, make, want) => {
    const doc = docOf(...make());
    const [twin, text] = [copyOf(doc), chars(doc)];
    normalizePage(doc, "load");
    expect(misfit(doc)).toBeNull();
    expect(json(doc).content).toEqual(want);
    expect(chars(doc).replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
    expect(normalizePage(doc, "again")).toEqual({ converted: 0, filled: 0 });
    // Another process, or the same one after a restart: not a byte of difference.
    normalizePage(twin, "load");
    expect(Y.encodeStateAsUpdate(twin)).toEqual(Y.encodeStateAsUpdate(doc));
  });

  test("what stood around something that is taken out of a paragraph becomes one text, with its marks: with two, people typing there get every word twice", () => {
    const doc = docOf(p(txt("ab", { bold: {} }), el("emoji", {}, txt(":)")), txt("cd"), el("image"), txt("ef", { italic: {} }), el("image"), txt("gh", { glow: {} })), el("codeBlock", {}, txt("i"), el("image"), txt("j", { bold: {} })));
    normalizePage(doc, "load");
    const [first, code] = page(doc).toArray() as Y.XmlElement[];
    expect([first!.length, code!.length]).toEqual([1, 1]);
    expect((first!.get(0) as Y.XmlText).toDelta()).toEqual([{ insert: "ab", attributes: { bold: {} } }, { insert: ":)cd" }, { insert: "ef", attributes: { italic: {} } }, { insert: "gh" }]);
    expect((code!.get(0) as Y.XmlText).toDelta()).toEqual([{ insert: "ij" }]);
  });

  test("what people write at the same time elsewhere on the page stays, and so does what they add to the result", () => {
    const start = docOf(p(txt("top")), el("callout", {}, p(txt("in"))));
    const tab = copyOf(start); // has it open while collab restarts
    const offline = edit(tab, () => textIn(tab).insert(3, "!"));
    const room = new Room(copyOf(start)).load();
    room.apply(offline);
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room.doc));
    const more = edit(tab, () => (node(tab, 1).get(0) as unknown as Y.XmlText).insert(2, "side"));
    room.apply(more);
    // It connects again and says what it knows: also that the original is deleted.
    room.apply(Y.encodeStateAsUpdate(tab));
    expect(chars(room.doc)).toBe("top!inside");
    expect(room.refused).toEqual([]);
  });

  test("2 MiB, and 60,000 unknown nodes, in a bounded time", () => {
    const time = (doc: Y.Doc) => {
      const start = performance.now();
      const done = normalizePage(doc, "load");
      return { ms: performance.now() - start, ...done };
    };
    const big = docOf(...Array.from({ length: 20_000 }, () => p(txt("x".repeat(80)))));
    expect(time(big).ms).toBeLessThan(5_000); // 0.1 s; the machine may be busy
    const unknown = docOf(...Array.from({ length: 60_000 }, () => el("x")));
    expect(time(unknown)).toMatchObject({ converted: 60_000, filled: 1 });
    const full = docOf(...Array.from({ length: 10_000 }, () => el("x", {}, txt("a"))));
    const done = time(full); // Yjs's own cleanup grows with the square: 0.6 s here, 16 s for 60,000; the server stops it at MAX_LOAD_MS
    expect(done.converted).toBe(10_000);
    expect(done.ms).toBeLessThan(10_000);
    expect(page(full).length).toBe(10_000);
  }, 30_000);

  test(`nesting past ${HARD_DEPTH} levels is seen at any depth, in any root, without recursion`, () => {
    for (const [n, root] of [[257, "default"], [100_000, "default"], [5_000, "elsewhere"]] as const) {
      const doc = new Y.Doc();
      edit(doc, () => {
        let into = doc.getXmlFragment(root);
        for (let i = 0; i < n; i++) {
          const e = el("blockquote");
          into.insert(0, [e]);
          into = e;
        }
      });
      expect(nestsTooDeep(doc), `${n} in ${root}`).toBe(true);
    }
    expect(nestsTooDeep(docOf(within(200, "blockquote", p())))).toBe(false);
  });
});

describe("the content sent to Go", () => {
  test("is what y-tiptap gives for a page that fits", () => {
    const doc = docOf(
      el("heading", { level: 2 }, txt("T"), el("mention", { id: "x" }), el("hardBreak")),
      p(txt("a", { link: { href: "https://a.b" }, bold: {} }), txt("b")),
      el("taskList", {}, el("taskItem", { checked: true }, p(txt("c")))),
      el("codeBlock", { language: "go" }, txt("x := 1\n")),
      p(),
    );
    const theirs = JSON.parse(JSON.stringify(yDocToProsemirrorJSON(doc, "default")).replaceAll('"attrs":{},', "").replaceAll(',"attrs":{}', "")) as unknown;
    expect(pageContent(doc)).toEqual(theirs);
  });

  test("is JSON of at most 64 levels for every document, normalized or not", () => {
    type N = { content?: N[] };
    for (const [what, make] of STORED) {
      const content = JSON.parse(JSON.stringify(pageContent(docOf(...make())))) as N;
      let depth = 0;
      for (let level: N[] = [content]; level.length > 0; level = level.flatMap((n) => n.content ?? [])) depth += 1;
      expect(depth, what).toBeLessThanOrEqual(64);
    }
  });
});
