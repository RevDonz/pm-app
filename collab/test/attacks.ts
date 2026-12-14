import * as Y from "yjs";
import { varBytes, varUint } from "./helpers.js";
import { edit, el, p, page, txt } from "./ydoc.js";

/** [what, the update a hostile client makes on top of its copy of the page, whether an honest newer tab could send it] */
export type Attack = [string, (doc: Y.Doc) => Uint8Array, boolean?];

const str = (s: string) => varBytes(Buffer.from(s));
const id = (i: { client: number; clock: number }) => [...varUint(i.client), ...varUint(i.clock)];
const ORIGIN = 0x80;
const RIGHT = 0x40;
const ELEMENT = [7, 3]; // ContentType, YXmlElement

/** An update written by hand: blocks of one client's structs, and no deletions. */
function wire(...blocks: Array<{ client: number; clock: number; structs: number[][] }>): Uint8Array {
  return Uint8Array.from([...varUint(blocks.length), ...blocks.flatMap((b) => [...varUint(b.structs.length), ...varUint(b.client), ...varUint(b.clock), ...b.structs.flat()]), 0]);
}
const paragraphAfter = (origin: { client: number; clock: number }) => [ELEMENT[0]! | ORIGIN, ...id(origin), ELEMENT[1]!, ...str("paragraph")];
const inRoot = (name: string) => [ELEMENT[0]!, 1, ...str("default"), ELEMENT[1]!, ...str(name)];

/** Deletes one struct. */
export function deletion(at: Y.ID): Uint8Array {
  return Uint8Array.from([0, 1, ...varUint(at.client), 1, ...varUint(at.clock), 1]);
}
/** `n` paragraphs that all claim to be right behind `origin`, with nothing to their right: Yjs walks past everything there for each. */
export function sameOrigin(origin: Y.ID, n: number, client = 9): Uint8Array {
  return wire({ client, clock: 0, structs: Array.from({ length: n }, () => paragraphAfter(origin)) });
}

const nest = (n: number, wrap: (inner: unknown) => Y.XmlElement = (inner) => el("blockquote", {}, inner)) => {
  let e = p(txt("x"));
  for (let i = 0; i < n; i++) e = wrap(e);
  return e;
};
const embed = (v: unknown) => {
  const t = new Y.XmlText();
  t.insertEmbed(0, v as object);
  return t;
};
const firstText = (doc: Y.Doc) => (page(doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;

/** Everything a page with one paragraph of text may not receive. */
export function attacks(): Attack[] {
  const push = (what: string, make: () => unknown[], schema?: boolean): Attack => [what, (doc) => edit(doc, (root) => root.push(make() as Y.XmlElement[])), schema];
  return [
    push("text at the root", () => [txt("X")]),
    push("a map at the root", () => [new Y.Map()]),
    ["a map at the root, deleted in the same update", (doc) => Y.mergeUpdates([edit(doc, (root) => root.push([new Y.Map() as unknown as Y.XmlElement])), edit(doc, (root) => root.delete(root.length - 1, 1))])],
    push("a hook", () => [new Y.XmlHook("paragraph")]),
    push("an array", () => [new Y.Array()]),
    push("a fragment", () => [new Y.XmlFragment()]),
    push("a plain text", () => [new Y.Text("X")]),
    push("a map in a paragraph", () => [p(txt("X"), new Y.Map())]),
    push("an element called text", () => [el("text", {}, txt("X"))]),
    push("an element called doc", () => [el("doc", {}, p(txt("X")))]),
    push("an unknown node", () => [el("callout", { tone: "warn" }, p(txt("X")))], true),
    push("a node called constructor", () => [el("constructor")], true),
    push("an unknown mark", () => [p(txt("X", { glow: {} }))], true),
    push("thousands of junk marks", () => [p(txt("X", Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [`bold--${String(i).padStart(8, "0")}`, {}]))))], true),
    push("a BigInt", () => [el("heading", { level: 10n }, txt("X"))]),
    push("NaN", () => [el("heading", { level: NaN }, txt("X"))]),
    push("an object as attribute", () => [el("heading", { level: { toString: 1 } }, txt("X"))]),
    push("a map as attribute", () => [el("heading", { level: new Y.Map() }, txt("X"))]),
    push("bytes as attribute", () => [el("heading", { level: new Uint8Array(3) }, txt("X"))]),
    ["an attribute on a text", (doc) => edit(doc, () => firstText(doc).setAttribute("a", "b"))],
    push("an embed", () => [p(embed({ a: 1 }))]),
    push("a type in an embed", () => [p(embed(new Y.Map()))]),
    push("a link without an address", () => [p(txt("X", { link: {} }))]),
    push("an address that is no string", () => [p(txt("X", { link: { href: { toString: 1 } } }))]),
    push("an object in a mark", () => [p(txt("X", { bold: { a: { b: 1 } } }))]),
    push("a mark in code", () => [el("codeBlock", {}, txt("X", { bold: {} }))]),
    push("a paragraph in a paragraph", () => [p(p(txt("X")))]),
    push("a list in a heading", () => [el("heading", {}, el("bulletList", {}, el("listItem", {}, p(txt("X")))))]),
    push("an item without its list", () => [el("listItem", {}, p(txt("X")))]),
    push("a paragraph in a list", () => [el("bulletList", {}, p(txt("X")))]),
    push("a task in a bullet list", () => [el("bulletList", {}, el("taskItem", {}, p(txt("X"))))]),
    push("text in a quote", () => [el("blockquote", {}, txt("X"))]),
    push("a break between blocks", () => [el("hardBreak")]),
    push("a break in code", () => [el("codeBlock", {}, el("hardBreak"))]),
    push("content in a rule", () => [el("horizontalRule", {}, p(txt("X")))]),
    push("content in a mention", () => [p(el("mention", { id: "m" }, txt("X")))]),
    push("62 quotes: no room for text at level 64", () => [nest(62)]),
    push("31 lists", () => [nest(31, (inner) => el("bulletList", {}, el("listItem", {}, p(), inner)))]),
    push("300 quotes around much text", () => [nest(300, (inner) => el("blockquote", {}, inner))]),
    ["thousands of levels", (doc) =>
      edit(doc, (root) => {
        let into = root;
        for (let i = 0; i < 5_000; i++) {
          const e = el("blockquote");
          into.insert(0, [e]);
          into = e;
        }
      })],
    ["another root", (doc) => edit(doc, () => doc.getMap("__tiptap_position_migrations:x").set("a", 1))],
    ["a node in another root", (doc) => edit(doc, () => doc.getXmlFragment("x").push([p()]))],
    ["characters right in a paragraph", (doc) => wire({ client: 9, clock: 0, structs: [[4, 0, ...id((page(doc).get(0) as Y.XmlElement)._item!.id), ...str("X")]] })],
    ["a node in a text", (doc) => wire({ client: 9, clock: 0, structs: [[7, 0, ...id(firstText(doc)._item!.id), 3, ...str("paragraph")]] })],
    ["a node in characters", (doc) => wire({ client: 9, clock: 0, structs: [[7, 0, ...id(firstText(doc)._start!.id), 3, ...str("paragraph")]] })],
    ["neighbours with different parents", (doc) => wire({ client: 9, clock: 0, structs: [[7 | ORIGIN | RIGHT, ...id((page(doc).get(0) as Y.XmlElement)._item!.id), ...id(firstText(doc)._item!.id), 3, ...str("paragraph")]] })],
    ["a node that refers to itself", () => wire({ client: 9, clock: 0, structs: [paragraphAfter({ client: 9, clock: 0 })] })],
    ["two nodes that refer to each other", () => wire({ client: 9, clock: 0, structs: [paragraphAfter({ client: 8, clock: 0 })] }, { client: 8, clock: 0, structs: [paragraphAfter({ client: 9, clock: 0 })] })],
    // Yjs keeps only the last section of a client; a reader of the decoded structs sees them all.
    ["one client in two sections", () => wire({ client: 9, clock: 0, structs: [inRoot("paragraph")] }, { client: 9, clock: 1, structs: [inRoot("paragraph")] })],
    ["a second, empty section of a client", () => wire({ client: 9, clock: 0, structs: [inRoot("paragraph")] }, { client: 9, clock: 0, structs: [] })],
    // A reader of both sections finds the quote under id 9:0, Yjs the paragraph: a paragraph in a paragraph.
    ["a paragraph in a paragraph behind a harmless section of the same client", () =>
      wire(
        { client: 9, clock: 0, structs: Array.from({ length: 8 }, () => inRoot("blockquote")) },
        { client: 9, clock: 0, structs: [inRoot("paragraph"), [7, 0, ...id({ client: 9, clock: 0 }), 3, ...str("paragraph")], [0, ...varUint(100)]] },
      )],
    ["a deletion of nothing", (doc) => Uint8Array.from([0, 1, ...varUint(firstText(doc)._start!.id.client), 1, 1, 0])],
    ["a text of no characters", (doc) => wire({ client: 9, clock: 0, structs: [[4 | ORIGIN, ...id(firstText(doc)._start!.lastId), ...str("")]] })],
    // A circle through a right neighbour, which the place of a struct does not come from: Yjs would keep both waiting for ever.
    ["a circle through a right neighbour", (doc) =>
      wire(
        { client: 9, clock: 0, structs: [[7 | ORIGIN | RIGHT, ...id((page(doc).get(0) as Y.XmlElement)._item!.id), ...id({ client: 8, clock: 0 }), 3, ...str("paragraph")]] },
        { client: 8, clock: 0, structs: [paragraphAfter({ client: 9, clock: 0 })] },
      )],
    // The next three start where a known change does, so Yjs looks at them although their beginning is not new.
    ["a known change that names a later one of its own", (doc) => wire({ ...firstText(doc)._start!.id, structs: [[4 | ORIGIN, ...id({ client: firstText(doc)._start!.id.client, clock: 1_000_000 }), ...str("h")]] })],
    ["a known change that continues somewhere else", (doc) => wire({ ...firstText(doc)._start!.id, structs: [[4 | ORIGIN, ...id((page(doc).get(0) as Y.XmlElement)._item!.id), ...str("X".repeat(10_000))]] })],
    // A struct whose first five characters are known ("hello") and whose rest is no text.
    ["the unknown rest of a known change is something else", (doc) => wire({ ...firstText(doc)._start!.id, structs: [[8, 1, ...str("default"), 7, ...Array<number>(7).fill(126)]] })],
  ];
}
