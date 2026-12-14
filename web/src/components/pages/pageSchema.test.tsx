import { readFileSync } from "node:fs";
import path from "node:path";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { Editor, getSchema } from "@tiptap/core";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { isAllowedPageHref, LOCAL_PAGE_DEPTH, MAX_PAGE_DEPTH, pageExtensions, pageFits, redrawMembers } from "./pageSchema";
import type { Member } from "@/lib/types";
import { BUDI, EVIL, evilAttrs, expectSafeDom, GO_KEPT, GO_REMOVED, goFile, member, members, SARI, STRANGER } from "./pageTestkit";

const ME = SARI;
let cleanup: (() => void)[] = [];
beforeEach(() => {
  // jsdom has no layout; ProseMirror asks for it when the editor has the focus.
  document.elementFromPoint ??= () => null;
});
afterEach(() => {
  for (const f of cleanup.reverse()) f();
  cleanup = [];
  vi.restoreAllMocks();
});

type Attrs = Record<string, unknown>;
type Kid = Y.XmlElement | Y.XmlText;
/** A raw Yjs element, as a client that is not our editor can write it. */
function el(name: string, attrs: Attrs = {}, ...kids: Kid[]): Y.XmlElement {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string);
  e.insert(0, kids);
  return e;
}
function txt(s: string, marks: Attrs = {}): Y.XmlText {
  const x = new Y.XmlText();
  x.insert(0, s, marks);
  return x;
}

function mount(document_: Y.Doc, m = members, over: Partial<ConstructorParameters<typeof Editor>[0]> = {}) {
  const awareness = new Awareness(document_);
  const provider = { awareness } as unknown as HocuspocusProvider;
  const onMisfit = vi.fn<(error: Error) => void>();
  const host = document.createElement("div");
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: pageExtensions({
      members: () => m, placeholder: "Mulai menulis…",
      collaboration: { document: document_, provider, user: { id: ME, name: "Sari", color: "#047857" }, onMisfit },
    }),
    ...over,
  });
  cleanup.push(() => {
    editor.destroy();
    awareness.destroy();
    host.remove();
  });
  return { editor, awareness, host, provider, onMisfit };
}
/** jsdom has no ClipboardEvent. */
const paste = (editor: Editor, html: string) => editor.view.pasteHTML(html, new Event("paste") as ClipboardEvent);
/** y-tiptap draws carets in a timer. */
const drawn = () => new Promise((done) => setTimeout(done, 5));

/** A colleague's update reaching this browser. */
function receive(to: Y.Doc, ...content: Y.XmlElement[]) {
  const from = new Y.Doc();
  Y.applyUpdate(from, Y.encodeStateAsUpdate(to));
  const before = Y.encodeStateVector(from);
  const f = from.getXmlFragment("default");
  f.insert(f.length, content);
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, before), "remote");
}
/** A colleague's cursor and name reaching this browser; returns their Yjs client id. */
function receiveAwareness(to: Awareness, state: Record<string, unknown>): number {
  const other = new Awareness(new Y.Doc());
  other.setLocalState(state);
  applyAwarenessUpdate(to, encodeAwarenessUpdate(other, [other.clientID]), "remote");
  const id = other.clientID;
  other.destroy();
  return id;
}

const hostile = () => [
  el("paragraph", evilAttrs,
    txt("a", { bold: evilAttrs }), txt("b", { link: { ...evilAttrs, href: "javascript:alert(1)" } }), txt("c", { link: { href: "java\tscript:alert(1)" } }),
    txt("d", { link: { ...evilAttrs, href: "https://contoh.co.id" } }), el("mention", { ...evilAttrs, id: BUDI, label: "Admin palsu", mentionSuggestionChar: "<b>" }), el("hardBreak", evilAttrs),
    el("emoji", evilAttrs, txt("x")), el("iframe", evilAttrs)),
  el("heading", { ...evilAttrs, level: `1 onload=${EVIL}` }, txt("judul")),
  el("orderedList", { ...evilAttrs, start: EVIL, type: EVIL }, el("listItem", evilAttrs, el("paragraph", {}, txt("satu")))),
  el("taskList", evilAttrs, el("taskItem", { ...evilAttrs, checked: EVIL }, el("paragraph", {}, txt("tugas")))),
  el("codeBlock", { ...evilAttrs, language: `x"><script>${EVIL}` }, txt("kode")),
  el("blockquote", evilAttrs, el("paragraph", {}, txt("kutip"))),
  el("horizontalRule", evilAttrs),
  el("blockquote", {}, el("iframe", evilAttrs, txt("x")), el("paragraph", {}, txt("kutip"))),
  el("iframe", { src: `https://${EVIL}.example` }),
  el("script", {}, txt("alert(1)")),
  el("image", { src: "x", onerror: "alert(1)" }),
];

describe("the schema", () => {
  const schema = () => getSchema(pageExtensions({ members: () => members }));
  const collabSchema = () => mount(new Y.Doc()).editor.schema;

  test("the 14 nodes and 5 marks are exactly the Go normaliser's", () => {
    const go = goFile("pagedoc.go");
    const names = (decl: string) => {
      const body = go.match(new RegExp(`${decl}\\s*=\\s*map\\[string\\]bool\\{([^}]*)\\}`))?.[1];
      expect(body, `${decl} in pagedoc.go`).toBeDefined();
      return [...body!.matchAll(/"(\w+)":/g)].map((m) => m[1]);
    };
    const nodes = [...names("containerNodes"), ...names("leafNodes")].sort();
    const marks = [...names("plainMarks"), ...[...go.matchAll(/case typ == "(\w+)":/g)].map((m) => m[1])].sort();
    expect(nodes).toHaveLength(14);
    expect(marks).toEqual(["bold", "code", "italic", "link", "strike"]);
    for (const s of [schema(), collabSchema()]) {
      expect(Object.keys(s.nodes).sort()).toEqual(nodes);
      expect(Object.keys(s.marks).sort()).toEqual(marks);
    }
    // The limits that both sides write down.
    expect(go).toContain("maxLinkHref = 2048");
    expect(go).toContain("maxListStart = 100000");
    expect(go).toContain(`MaxPageDocDepth = ${MAX_PAGE_DEPTH}`);
    expect(go).toContain("`^[a-z0-9+#-]{1,20}$`");
  });

  test("a node or mark holds only its own attributes; a class, style or label has nowhere to go", () => {
    const attrsOf = (types: Record<string, { spec: { attrs?: object | null } }>) =>
      Object.fromEntries(Object.entries(types).map(([n, v]) => [n, Object.keys(v.spec.attrs ?? {})]).filter(([, a]) => a.length));
    for (const s of [schema(), collabSchema()]) {
      expect(attrsOf(s.nodes)).toEqual({ heading: ["level"], orderedList: ["start"], codeBlock: ["language"], taskItem: ["checked"], mention: ["id"] });
      expect(attrsOf(s.marks)).toEqual({ link: ["href"] });
    }
  });
});

describe("isAllowedPageHref", () => {
  test("agrees with SafePageHref on the Go test vectors", () => {
    for (const h of GO_KEPT) expect(isAllowedPageHref(h), JSON.stringify(h)).toBe(true);
    for (const h of GO_REMOVED) expect(isAllowedPageHref(h), JSON.stringify(h)).toBe(false);
  });

  test("and on what url.Parse refuses and browsers repair", () => {
    for (const h of ["https://a.b/%zz", "https://a.b/#%g1", "https://%41.b/", "https://a.b:8x/", "https://[::1", "mailto:/a@b.c", "mailto:?subject=x", "mailto:#x", "https://\ud800.b", "https://a.b/\ud800", "https:/a.b", "https://?x", "https://#x", "https://a{b}.c"]) {
      expect(isAllowedPageHref(h), JSON.stringify(h)).toBe(false);
    }
    for (const h of ["https://[::1]:8080/x", "https://a.b?x=%zz", "https://bücher.example/ß", "mailto:a@b.c?subject=Halo%20tim", "https://a.b/%C3%A9#bagian-2"]) {
      expect(isAllowedPageHref(h), JSON.stringify(h)).toBe(true);
    }
    for (const h of [null, undefined, 7, {}, ["https://a.b"]]) expect(isAllowedPageHref(h as unknown as string)).toBe(false);
  });
});

describe("a colleague's raw Yjs update", () => {
  test("puts nothing in the DOM but the schema's elements and fixed attributes", () => {
    const doc = new Y.Doc();
    const { editor, host } = mount(doc);
    receive(doc, ...hostile());
    expectSafeDom(editor.view.dom);
    expect(host.querySelectorAll("a[href]")).toHaveLength(1);
    expect(host.querySelector("a[href]")!.getAttribute("href")).toBe("https://contoh.co.id");
    expect(host.querySelector("[data-type=mention]")!.textContent).toBe("@Budi Santoso");
    expect(host.querySelector("h1")!.textContent).toBe("judul");
    expect(host.querySelector<HTMLInputElement>("[data-type=taskItem] input")!.checked).toBe(false);
    expect(host.querySelector("ol")!.hasAttribute("start")).toBe(false);
    expect(editor.getText()).not.toContain("Admin palsu");
    expectSafeDom(new DOMParser().parseFromString(editor.getHTML(), "text/html").body); // what a copy puts on the clipboard
  });

  test("the same when it is replayed from the stored state on load", () => {
    const doc = new Y.Doc();
    receive(doc, ...hostile());
    expectSafeDom(mount(doc).editor.view.dom);
  });

  test("an attribute changed later on a node that is already shown", () => {
    const doc = new Y.Doc();
    const { editor, host } = mount(doc);
    receive(doc, el("taskList", {}, el("taskItem", { checked: true as unknown as string }, el("paragraph", {}, txt("tugas")))), el("heading", { level: 2 as unknown as string }, txt("judul")));
    const item = () => host.querySelector("[data-type=taskItem]")!;
    expect(item().querySelector("input")!.checked).toBe(true);
    const f = doc.getXmlFragment("default");
    doc.transact(() => {
      const task = (f.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
      for (const [k, v] of Object.entries({ ...evilAttrs, checked: EVIL })) task.setAttribute(k, v as string);
      (f.get(1) as Y.XmlElement).setAttribute("level", 99 as unknown as string);
    }, "remote");
    expectSafeDom(editor.view.dom);
    expect(item().querySelector("input")!.checked).toBe(false);
    expect(item().getAttribute("data-checked")).toBe("false");
    expect(host.querySelector("h3")!.textContent).toBe("judul");
  });

  test("a click on a refused link opens nothing; on an allowed one a tab without an opener", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const doc = new Y.Doc();
    const { editor, host } = mount(doc);
    receive(doc, el("paragraph", {}, txt("klik", { link: { href: "javascript:alert(1)" } })));
    expect(host.querySelector("a")).toBeNull();
    // jsdom has no layout, so the click goes to the handlers directly.
    const click = (target: Element) => editor.view.someProp("handleClick", (f) => f(editor.view, 1, { target, button: 0 } as unknown as MouseEvent));
    click(host.querySelector("p > span")!);
    expect(open).not.toHaveBeenCalled();
    receive(doc, el("paragraph", {}, txt("klik", { link: { href: "https://contoh.co.id" } })));
    click(host.querySelector("a")!);
    expect(open.mock.calls).toEqual([["https://contoh.co.id", "_blank", "noopener,noreferrer"]]);
  });
});

// AppSec's documents (review of T21): shapes that our editor never makes and that stop y-tiptap or the tab.
describe("documents no normal client can make", () => {
  type Build = (f: Y.XmlFragment) => void;
  const p = (...kids: unknown[]) => el("paragraph", {}, ...(kids as Kid[]));
  /** `levels` quotes around a paragraph, put in place from the outside in: Yjs' own building is recursive. */
  const deep = (levels: number, size = 1): Build => (f) => {
    let at: Y.XmlFragment = f;
    for (let i = 0; i < levels; i++) {
      const q = el("blockquote");
      at.push([q]);
      at = q;
    }
    at.push([p(txt("x".repeat(size)))]);
  };
  const map = () => new Y.Map([["a", 1]]);
  const shapes: Record<string, Build> = {
    "text at the root": (f) => f.push([txt("x")]),
    "a map at the root": (f) => f.push([map() as unknown as Kid]),
    "a hook at the root": (f) => f.push([new Y.XmlHook("a") as unknown as Kid]),
    "a plain value at the root": (f) => f.push([7, "x", { a: 1 }] as unknown as Kid[]),
    "an element named text": (f) => f.push([p(el("text", {}, txt("z"))), el("text"), el("codeBlock", {}, el("text"))]),
    "an element named doc": (f) => f.push([el("doc", {}, p(txt("x")))]),
    "a map in a paragraph": (f) => f.push([p(map(), txt("x"))]),
    "a hook in a paragraph": (f) => f.push([p(new Y.XmlHook("paragraph"), txt("x"))]),
    "a fragment in a paragraph": (f) => f.push([p(new Y.XmlFragment(), txt("x"))]),
    "attribute values that are not plain": (f) =>
      f.push([
        el("heading", { level: { toString: 1, valueOf: 1 } }, txt("a")), el("heading", { level: map() }, txt("b")), el("heading", { level: BigInt(10) }, txt("c")),
        el("heading", { level: Infinity }, txt("d")), el("codeBlock", { language: ["js"] }, txt("e")), el("orderedList", { start: { toString: 1 } }, el("listItem", {}, p(txt("f")))),
        el("taskList", {}, el("taskItem", { checked: { toString: null } }, p(txt("g")))), p(el("mention", { id: { toLowerCase: 1 } })),
      ]),
    "300 quotes around 900 KB": deep(300, 900_000),
    "20,000 quotes": deep(20_000),
  };
  /** Every item still in the page, with its level; the document is level 1. */
  function survey(doc: Y.Doc) {
    const seen: { level: number; type: unknown }[] = [];
    const next: [Y.XmlFragment, number][] = [[doc.getXmlFragment("default"), 1]];
    for (let at = next.pop(); at; at = next.pop()) {
      for (const kid of at[0].toArray() as unknown[]) {
        seen.push({ level: at[1] + 1, type: kid });
        if (kid instanceof Y.XmlElement) next.push([kid, at[1] + 1]);
      }
    }
    return seen;
  }
  function server(build: Build) {
    const from = new Y.Doc();
    from.getXmlFragment("default").push([p(txt("awal"))]);
    from.transact(() => build(from.getXmlFragment("default")));
    return Y.encodeStateAsUpdate(from);
  }

  test.each(Object.entries(shapes))("%s: on load and live, the page opens, shows the rest and goes on", (_name, build) => {
    for (const live of [false, true]) {
      const doc = new Y.Doc();
      const state = server(build);
      if (!live) Y.applyUpdate(doc, state, "remote");
      const { editor, host, provider } = mount(doc);
      const sent: unknown[] = [];
      doc.on("update", (_u: Uint8Array, origin: unknown) => void (origin !== provider && sent.push(origin)));
      if (live) Y.applyUpdate(doc, state, provider);
      expect(host.textContent).toContain("awal");
      expectSafeDom(editor.view.dom);
      for (const { level, type } of survey(doc)) {
        expect(level).toBeLessThanOrEqual(MAX_PAGE_DEPTH);
        expect(type instanceof Y.XmlElement || type instanceof Y.XmlText).toBe(true);
      }
      expect(sent).toEqual([]); // the repair is collab's: this client only looks away, it does not edit the page
      // Not receive(): another Yjs document without this guard overflows on deleting so many levels.
      const colleague = new Y.Doc();
      Y.applyUpdate(colleague, state);
      const known = Y.encodeStateVector(colleague);
      colleague.getXmlFragment("default").push([p(txt("sesudah"))]);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(colleague, known), provider);
      expect(host.textContent).toContain("sesudah");
      const before = doc.getXmlFragment("default").length;
      editor.commands.insertContentAt(1, "L");
      expect(host.textContent).toContain("Lawal");
      expect(doc.getXmlFragment("default").length).toBe(before);
    }
  });

  test("level 64 is the deepest, as in Go; what is there stays", () => {
    // Document 1, quotes 2…62, paragraph 63, its text 64.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, server(deep(61)), "remote");
    expect(mount(doc).host.querySelectorAll("blockquote")).toHaveLength(61);
    expect(Math.max(...survey(doc).map((s) => s.level))).toBe(64);
    const over = new Y.Doc();
    Y.applyUpdate(over, server(deep(62)), "remote");
    mount(over);
    expect(Math.max(...survey(over).map((s) => s.level))).toBeLessThanOrEqual(64);
    expect(over.getXmlFragment("default").toString()).not.toContain("x");
  });

  test("a node made deep by several small updates is caught at the one that goes too far", () => {
    const doc = new Y.Doc();
    const { provider } = mount(doc);
    const from = new Y.Doc();
    let at: Y.XmlFragment = from.getXmlFragment("default");
    for (let i = 0; i < 80; i++) {
      const before = Y.encodeStateVector(from);
      const q = el("blockquote", {}, p(txt(String(i))));
      at.push([q]);
      at = q;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(from, before), provider);
    }
    expect(Math.max(...survey(doc).map((s) => s.level))).toBe(64);
  });

  test("an ordinary page and ordinary typing are left alone: not one deletion, and no transaction of its own", () => {
    const doc = new Y.Doc();
    const { provider } = mount(doc);
    let transactions = 0;
    doc.on("afterTransaction", () => void transactions++);
    const from = new Y.Doc();
    from.getXmlFragment("default").push([el("heading", { level: 2 }, txt("judul")), el("taskList", {}, el("taskItem", { checked: true }, p(txt("a", { bold: {} }))))]);
    const state = Y.encodeStateAsUpdate(from);
    Y.applyUpdate(doc, state, provider);
    expect(transactions).toBe(1);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(state);
  });
});

describe("content that does not fit the schema (an old tab during a deploy)", () => {
  const table = () => el("table", {}, el("paragraph", {}, txt("sel")));

  test("stays in the shared document; the editor is told, locks, and writes nothing", () => {
    for (const live of [false, true]) {
      const doc = new Y.Doc();
      receive(doc, el("paragraph", {}, txt("awal")));
      if (!live) receive(doc, table());
      const { editor, onMisfit } = mount(doc);
      if (live) receive(doc, table());
      expect(onMisfit).toHaveBeenCalledTimes(1);
      expect(onMisfit.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(editor.isEditable).toBe(false);
      const before = doc.getXmlFragment("default").toString();
      expect(before).toContain("<table><paragraph>sel</paragraph></table>");
      editor.commands.insertContentAt(1, "x");
      expect(doc.getXmlFragment("default").toString()).toBe(before);
      expect(pageFits(doc, "remote")).toBe(false);
    }
  });

  test("pageFits: true again once collab has repaired it, and only looks", () => {
    const doc = new Y.Doc();
    expect(pageFits(doc, "remote")).toBe(true); // a new page
    receive(doc, el("paragraph", {}, txt("awal")), table());
    const state = Y.encodeStateAsUpdate(doc);
    expect(pageFits(doc, "remote")).toBe(false);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(state);
    const f = doc.getXmlFragment("default");
    doc.transact(() => {
      f.delete(1, 1);
      f.insert(1, [el("paragraph", {}, txt("sel"))]);
    }, "remote");
    expect(pageFits(doc, "remote")).toBe(true);
    const { editor, host, onMisfit } = mount(doc);
    expect(onMisfit).not.toHaveBeenCalled();
    expect(editor.isEditable).toBe(true);
    expect(host.textContent).toBe("awalsel");
  });
});

describe("a page without a single block fits: ordinary people make one, and collab fills it a moment later", () => {
  const settled = () => new Promise((done) => setTimeout(done, 5));

  test("Ctrl+Z of everything on a new page: goes on in the same editor, and redo brings the text back", async () => {
    const doc = new Y.Doc();
    const { editor, onMisfit, host } = mount(doc);
    editor.commands.insertContent("catatan");
    expect(editor.commands.undo()).toBe(true);
    expect(doc.getXmlFragment("default").length).toBe(0);
    await settled();
    expect(onMisfit).not.toHaveBeenCalled();
    expect(editor.isEditable).toBe(true);
    expect(editor.view.editable).toBe(true);
    expect(host.querySelectorAll(".ProseMirror > p")).toHaveLength(1);
    expect(doc.getXmlFragment("default").length).toBe(0); // the paragraph to fill it is collab's to write
    expect(editor.commands.redo()).toBe(true);
    expect(host.textContent).toBe("catatan");
  });

  test("two people delete each other's last paragraph: typing goes on, with and without collab's new paragraph", async () => {
    for (const filled of [true, false]) {
      const doc = new Y.Doc();
      receive(doc, el("paragraph", {}, txt("a")));
      const { editor, onMisfit, host } = mount(doc);
      doc.transact(() => doc.getXmlFragment("default").delete(0, 1), "remote");
      if (filled) receive(doc, el("paragraph")); // at once, in the same turn
      await settled();
      if (filled) receive(doc, el("paragraph", {}, txt("dari Budi")));
      expect(onMisfit).not.toHaveBeenCalled();
      editor.commands.insertContentAt(1, "lanjut");
      expect(host.textContent).toContain("lanjut");
      expect(doc.getXmlFragment("default").toString()).toContain("lanjut");
      receive(doc, el("paragraph", {}, txt("lagi")));
      expect(host.textContent).toContain("lagi");
      expect(pageFits(doc, "remote")).toBe(true);
    }
  });
});

test("pageFits takes the impossible shapes out first: a tab that locked over one unlocks once the rest fits", () => {
  const doc = new Y.Doc();
  receive(doc, el("paragraph", {}, txt("awal")));
  const { editor } = mount(doc);
  editor.destroy(); // locked and taken away: nobody guards the document meanwhile
  receive(doc, el("text"));
  const sent: unknown[] = [];
  doc.on("update", (_u: Uint8Array, origin: unknown) => sent.push(origin));
  expect(pageFits(doc, "provider")).toBe(true);
  expect(sent).toEqual(["provider"]); // with the provider's origin: not sent, and not this person's change
});

describe("this person cannot nest deeper than a few levels above the limit", () => {
  /** `n` quotes in each other around one paragraph: its text is on level n + 3. */
  const quotes = (n: number, text: string) => {
    let at = el("paragraph", {}, txt(text));
    for (let i = 0; i < n; i++) at = el("blockquote", {}, at);
    return at;
  };
  const opened = (n: number) => {
    const doc = new Y.Doc();
    receive(doc, quotes(n, "dalam"));
    const { editor } = mount(doc);
    let pos = 0;
    editor.state.doc.descendants((node, at) => {
      if (node.isText) pos = at;
    });
    editor.commands.setTextSelection(pos + 1);
    return { doc, editor, text: () => doc.getXmlFragment("default").toString() };
  };
  const deepest = LOCAL_PAGE_DEPTH - 3;

  test("one more quote: yes up to the limit, not beyond it", () => {
    const x = opened(deepest - 1);
    expect(x.editor.commands.setBlockquote()).toBe(true);
    expect(x.text().split("<blockquote>")).toHaveLength(deepest + 1);
    const before = x.text();
    x.editor.commands.setBlockquote();
    expect(x.text()).toBe(before);
    expect(x.editor.state.doc.textContent).toBe("dalam");
  });

  test("where a colleague (or an attacker) already went deeper, typing, Enter and lifting out still work", () => {
    const { doc, editor, text } = opened(MAX_PAGE_DEPTH - 3);
    editor.commands.insertContent("x");
    expect(text()).toContain("dxalam");
    editor.commands.splitBlock();
    expect(text()).toContain("<paragraph>dx</paragraph><paragraph>alam</paragraph>");
    const before = text();
    editor.commands.setBlockquote();
    expect(text()).toBe(before);
    editor.commands.unsetBlockquote();
    expect(text()).not.toBe(before);
    receive(doc, el("paragraph", {}, txt("dari Budi"))); // a colleague's change is never refused
    expect(editor.state.doc.textContent).toContain("dari Budi");
  });

  test("pasted deep content is not taken over", () => {
    const { editor, text } = opened(2);
    const before = text();
    paste(editor, `<p>a</p>${"<blockquote>".repeat(70)}<p>x</p><p>y</p>${"</blockquote>".repeat(70)}<p>b</p>`);
    expect(text()).toBe(before);
    paste(editor, "<blockquote><p>boleh</p></blockquote>");
    expect(text()).toContain("boleh");
  });

  test("nor content that is dropped or dragged there", () => {
    const { editor, text } = opened(40);
    const before = text();
    const { schema, tr, selection } = editor.state;
    let deep = schema.node("paragraph", null, schema.text("x"));
    for (let i = 0; i < 25; i++) deep = schema.node("blockquote", null, deep);
    const at = selection.$from.after(selection.$from.depth);
    // What ProseMirror dispatches for a drop: the old place deleted and the slice put in, in one transaction.
    editor.view.dispatch(tr.delete(selection.from, selection.from + 1).insert(tr.mapping.map(at), deep).setMeta("uiEvent", "drop"));
    expect(text()).toBe(before);
  });
});

test("redrawMembers: names and colours follow the member list in an open editor, without a change to the page", async () => {
  const doc = new Y.Doc();
  const live = new Map<string, Member>();
  const { awareness, host } = mount(doc, live);
  receive(doc, el("paragraph", {}, txt("halo"), el("mention", { id: BUDI })));
  const at = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex((doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText, 1));
  receiveAwareness(awareness, { user: { id: BUDI, name: "", color: "" }, cursor: { anchor: at, head: at } });
  await drawn();
  const mention = host.querySelector('[data-type="mention"]')!;
  const label = host.querySelector<HTMLElement>(".collaboration-carets__label")!;
  expect([mention.textContent, label.textContent]).toEqual(["@Anggota tidak dikenal", "Anggota tidak dikenal"]);
  const state = Y.encodeStateAsUpdate(doc);
  live.set(BUDI, member(BUDI, "Budi Baru", "#a21caf"));
  redrawMembers(host, live);
  await drawn();
  expect([host.querySelector('[data-type="mention"]'), host.querySelector(".collaboration-carets__label")]).toEqual([mention, label]);
  expect([mention.textContent, label.textContent]).toEqual(["@Budi Baru", "Budi Baru"]);
  expect(label.style.backgroundColor).toBe("rgb(162, 28, 175)");
  expect(Y.encodeStateAsUpdate(doc)).toEqual(state);
});

test("indentation stops growing at the eighth level", () => {
  // Without the limit 1.9 MB of text, 61 quotes deep, has no width left: one character per line, 10 s of layout
  // (Chromium). jsdom has no layout; what can be checked here is that every indenting block is counted.
  const doc = new Y.Doc();
  const { host } = mount(doc);
  receive(doc, el("blockquote", {}, el("bulletList", {}, el("listItem", {}, el("paragraph"), el("orderedList", {}, el("listItem", {}, el("paragraph"), el("taskList", {}, el("taskItem", {}, el("paragraph")))))))));
  for (const b of host.querySelectorAll("blockquote, ul, ol")) expect(b.classList.contains("page-indent")).toBe(true);
  const css = readFileSync(path.resolve(import.meta.dirname, "../../app/globals.css"), "utf8");
  expect(css).toMatch(/(?:\.page-indent ){8}\{\s*margin-left: calc\(-1 \* var\(--page-indent\)\);/);
});

describe("carets", () => {
  const cursorIn = (doc: Y.Doc) => {
    const at = (i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex((doc.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText, i));
    return { anchor: at(0), head: at(4) }; // "halo" is selected
  };
  function opened(m = members) {
    const doc = new Y.Doc();
    const x = mount(doc, m);
    receive(doc, el("paragraph", {}, txt("halo tim")));
    return { doc, ...x, caret: () => x.host.querySelectorAll<HTMLElement>(".collaboration-carets__caret") };
  }

  test("the name and colour come from the member store by user id, never from awareness", async () => {
    const { doc, awareness, host, caret } = opened();
    receiveAwareness(awareness, { user: { id: BUDI, name: "Admin palsu", color: "red;background:url(//jahat)" }, cursor: cursorIn(doc) });
    await drawn();
    expect(caret()).toHaveLength(1);
    expect(caret()[0].textContent).toBe("Budi Santoso");
    expect(caret()[0].style.borderColor).toBe("rgb(91, 76, 240)");
    expect(host.querySelector(".collaboration-carets__selection")!.textContent).toBe("halo");
    expect(host.innerHTML).not.toMatch(/Admin palsu|jahat/);
  });

  test("an unknown user has no name of their own; a member colour that is not #rrggbb is not used", async () => {
    const { doc, awareness, host, caret } = opened(new Map([[BUDI, member(BUDI, "Budi", "red;background:url(//jahat)")]]));
    receiveAwareness(awareness, { user: { id: STRANGER, name: "Admin palsu", color: "#ff0000" }, cursor: cursorIn(doc) });
    receiveAwareness(awareness, { user: { id: [BUDI], name: "Admin palsu", color: "#ff0000" }, cursor: cursorIn(doc) });
    receiveAwareness(awareness, { user: { id: BUDI, name: "Admin palsu", color: "#ff0000" }, cursor: cursorIn(doc) });
    await drawn();
    expect([...caret()].map((c) => c.textContent).sort()).toEqual(["Anggota tidak dikenal", "Anggota tidak dikenal", "Budi"]);
    for (const c of caret()) expect(c.style.borderColor).toBe("rgb(51, 65, 85)");
    expect(host.innerHTML).not.toMatch(/Admin palsu|jahat|rgb\(255, 0, 0\)|#ff0000/);
    expectSafeDom(host.querySelector(".ProseMirror")!);
  });

  test("a broken cursor neither throws nor cuts the editor off from the document", async () => {
    const { doc, awareness, host, caret } = opened();
    const id = { client: doc.clientID, clock: 0 };
    const nested = JSON.parse('{"__proto__":{"x":1}}');
    const broken = [{}, 7, "x", [], { anchor: null, head: null }, { anchor: {}, head: {} }, { anchor: { type: id }, head: { type: { client: "x", clock: -1 } } }, { anchor: { item: { client: 1, clock: 0.5 } }, head: { tname: "lain" } }, { anchor: { tname: {} }, head: { tname: "default", assoc: "x" } }, nested];
    for (const cursor of broken) {
      receiveAwareness(awareness, { user: { id: BUDI, name: "x", color: "#ff0000" }, cursor });
      await drawn(); // an exception here fails the run
      receive(doc, el("paragraph", {}, txt("lagi")));
    }
    expect(host.textContent!.match(/lagi/g)).toHaveLength(broken.length);
    expect(doc.share.has("lain")).toBe(false);
    receive(doc, el("paragraph", {}, txt("baris dua")));
    expect(host.textContent).toContain("baris dua");
    receiveAwareness(awareness, { user: { id: BUDI, name: "x", color: "#ff0000" }, cursor: cursorIn(doc) });
    await drawn();
    expect([...caret()].map((c) => c.textContent)).toContain("Budi Santoso");
  });

  test("a name or colour that is not text costs only that one caret", async () => {
    const { doc, awareness, caret } = opened();
    receiveAwareness(awareness, { user: { id: BUDI, name: "x", color: "#ff0000" }, cursor: cursorIn(doc) });
    for (const user of [{ id: STRANGER, name: "x", color: { toString: 1 } }, { id: STRANGER, name: "x", color: { toString: null } }, { id: STRANGER, name: ["x"], color: "#ff0000" }, { id: STRANGER, name: { a: 1 }, color: 7 }]) {
      receiveAwareness(awareness, { user, cursor: cursorIn(doc) });
    }
    await drawn();
    expect([...caret()].map((c) => c.textContent)).toEqual(["Budi Santoso"]);
  });

  test("whatever else fails while drawing carets, the text goes on", async () => {
    const doc = new Y.Doc();
    const broken = new Map(members);
    broken.get = () => {
      throw new Error("x");
    };
    const { awareness, host } = mount(doc, broken);
    receive(doc, el("paragraph", {}, txt("halo tim")));
    receiveAwareness(awareness, { user: { id: BUDI, name: "x", color: "#ff0000" }, cursor: cursorIn(doc) });
    await drawn();
    receive(doc, el("paragraph", {}, txt("baris dua")));
    expect(host.textContent).toContain("baris dua");
  });
});

describe("the editor writes only what a person did", () => {
  test("opening a page changes nothing in the shared document: no trailing paragraph, no new links", () => {
    const doc = new Y.Doc();
    receive(doc, el("paragraph", {}, txt("lihat https://contoh.co.id")), el("heading", { level: 2 as unknown as string }, txt("akhir")));
    const before = Y.encodeStateVector(doc);
    const { editor } = mount(doc);
    receive(doc, el("paragraph", {}, txt("juga https://contoh.co.id/b ")), el("heading", { level: 2 as unknown as string }, txt("penutup")));
    expect(editor.view.dom.querySelector("a")).toBeNull();
    const own = (state: Uint8Array) => Y.decodeStateVector(state).get(doc.clientID) ?? 0;
    expect(own(Y.encodeStateVector(doc))).toBe(own(before));
    // The first change here brings nothing along either.
    editor.commands.insertContentAt(1, "x");
    expect(doc.getXmlFragment("default").toString()).toBe(
      '<paragraph>xlihat https://contoh.co.id</paragraph><heading level="2">akhir</heading><paragraph>juga https://contoh.co.id/b </paragraph><heading level="2">penutup</heading>',
    );
  });

  test("a URL typed here does become a link; one outside the allow-list does not", () => {
    const { editor, host } = mount(new Y.Doc());
    editor.commands.insertContent("https://contoh.co.id ");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://contoh.co.id");
    editor.commands.setContent("<p>teks</p>");
    editor.commands.selectAll();
    expect(editor.commands.setLink({ href: "javascript:alert(1)" })).toBe(false);
    expect(editor.commands.setLink({ href: "https://contoh.co.id/c" })).toBe(true);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://contoh.co.id/c");
  });

  test("pasted HTML with a table and an image keeps the cell text and drops the image", () => {
    const { editor, host } = mount(new Y.Doc());
    paste(editor, '<p>awal</p><table><thead><tr><th>Nama</th><th>Umur</th></tr></thead><tbody><tr><td>Budi</td><td><p>30</p></td></tr></tbody></table><img src="https://jahat.example/x.png" onerror="alert(1)" alt="foto"><p>akhir</p>');
    expect([...host.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["awal", "Nama", "Umur", "Budi", "30", "akhir"]);
    expect(host.querySelectorAll("table, td, img:not(.ProseMirror-separator)")).toHaveLength(0);
    expectSafeDom(editor.view.dom);
  });

  test("pasted HTML brings no attributes, unsafe links or fake mentions into the document", () => {
    const { editor, host } = mount(new Y.Doc());
    paste(
      editor,
      `<h2 class="${EVIL}" style="position:fixed">judul</h2><p onclick="alert('${EVIL}')"><a href="javascript:alert('${EVIL}')">a</a> <a href="https://contoh.co.id" target="_self" class="${EVIL}">b</a> ` +
        `<span data-type="mention" data-id="${BUDI.toUpperCase()}" data-label="Admin palsu">@Admin palsu</span> <span data-type="mention" data-id="x">@Teks</span></p><iframe src="https://${EVIL}.example"></iframe><script>alert(1)</script>` +
        `<pre><code class="language-${EVIL}&quot;">kode</code></pre><ol start="999999999"><li>x</li></ol>`,
    );
    expectSafeDom(editor.view.dom);
    expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://contoh.co.id"]);
    const json = JSON.stringify(editor.getJSON());
    expect(json).not.toMatch(/jahat|Admin palsu|javascript|999999999/);
    expect(json).toContain(`"attrs":{"id":"${BUDI}"}`); // canonical, and only the id
    expect(json).toContain("@Teks");
  });
});

test("task items: a tick goes into the document; the checkbox says what it ticks", () => {
  const doc = new Y.Doc();
  const { editor, host } = mount(doc);
  receive(doc, el("taskList", {}, el("taskItem", {}, el("paragraph", {}, txt("beli kopi")))));
  const input = () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  expect(input().getAttribute("aria-label")).toBe("Tugas: beli kopi");
  input().click();
  expect(editor.state.doc.child(0).child(0).attrs).toEqual({ checked: true });
  expect(input().checked).toBe(true);
});

// data-pm-slice carries the nodes around a copied piece with their attributes as JSON, past every parseHTML.
test("pasted attribute values are cleaned, also the ones a crafted data-pm-slice carries", () => {
  const doc = new Y.Doc();
  const { editor } = mount(doc);
  const marked = (tag: string, context: unknown[], inner: string) => `<${tag} data-pm-slice='0 0 ${JSON.stringify(context)}'>${inner}</${tag}>`;
  const hostileValue = { toString: 1 };
  // Each at the end of the page, into an empty paragraph of its own.
  for (const html of [
    marked("span", ["heading", { level: hostileValue }], "judul"),
    marked("p", ["orderedList", { start: hostileValue }, "listItem", null], "satu"),
    marked("span", ["codeBlock", { language: `x"><b>` }], "kode"),
    marked("p", ["taskList", null, "taskItem", { checked: hostileValue }], "tugas"),
    marked("p", ["blockquote", null], `<span data-type="mention" data-id="${BUDI}"></span> ada`),
  ]) {
    editor.commands.insertContentAt(editor.state.doc.content.size, { type: "paragraph" });
    editor.commands.focus("end");
    paste(editor, html);
  }
  const found: Record<string, unknown[]> = {};
  editor.state.doc.descendants((n) => {
    for (const [name, value] of Object.entries(n.attrs)) (found[`${n.type.name}.${name}`] ??= []).push(value);
  });
  expect(found["heading.level"]).toEqual([1]);
  expect(found["orderedList.start"]).toEqual([1]);
  expect(found["codeBlock.language"]).toEqual([null]);
  expect(found["taskItem.checked"]).toEqual([false]);
  expect(found["mention.id"]).toEqual([BUDI]); // a real one stays
  expect(JSON.stringify(doc.getXmlFragment("default").toJSON())).not.toContain("[object");
});

// T22b: two people typing in the same empty line each made their own Y.XmlText in it, and y-tiptap joined the
// two by rewriting them: letters got lost or came twice. So an empty text block never is without one.
describe("an empty text block holds an empty text, so two people type into the same one (T22b)", () => {
  /** Two tabs of one page; what one writes reaches the other only at `meet()`, as with a slow network. */
  function pair(start: (editor: Editor) => void) {
    const [a, b] = [new Y.Doc(), new Y.Doc()];
    const first = mount(a);
    start(first.editor);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), "remote");
    const second = mount(b);
    const meet = () => {
      const [ofA, ofB] = [Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))];
      Y.applyUpdate(b, ofA, "remote");
      Y.applyUpdate(a, ofB, "remote");
    };
    return { a, b, first, second, meet };
  }
  /** The position inside the n-th empty text block. */
  function emptyLine(editor: Editor, n = 0): number {
    const at: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.childCount === 0) at.push(pos + 1);
    });
    return at[n];
  }
  const textsPerBlock = (type: Y.XmlFragment): number[] =>
    type.toArray().flatMap((c) => {
      if (!(c instanceof Y.XmlElement)) return [];
      if (["paragraph", "heading", "codeBlock"].includes(c.nodeName)) return [c.toArray().filter((k) => k instanceof Y.XmlText).length];
      return textsPerBlock(c);
    });

  const STARTS: [string, (editor: Editor) => void][] = [
    ["a new line after Enter", (e) => void e.chain().insertContent("atas").splitBlock().run()],
    ["a line above the first, Enter at its start", (e) => void e.chain().insertContent("atas").setTextSelection(1).splitBlock().run()],
    ["a new list item", (e) => void e.chain().toggleBulletList().insertContent("satu").splitListItem("listItem").run()],
    ["a new task", (e) => void e.chain().toggleTaskList().insertContent("satu").splitListItem("taskItem").run()],
    ["a heading just chosen", (e) => void e.chain().insertContent("atas").splitBlock().setHeading({ level: 2 }).run()],
    ["a line emptied again", (e) => void e.chain().insertContent("a").setHardBreak().insertContent("b").setTextSelection({ from: 1, to: 4 }).deleteSelection().run()],
  ];

  test.each(STARTS)("%s: both type at once, every letter is there once, on both sides", async (_what, start) => {
    const { a, first, second, meet } = pair(start);
    expect(textsPerBlock(a.getXmlFragment("default"))).not.toContain(0);
    first.editor.commands.insertContentAt(emptyLine(first.editor), "aaa");
    second.editor.commands.insertContentAt(emptyLine(second.editor), "bbb");
    meet();
    await drawn();
    const text = first.editor.state.doc.textContent;
    expect(second.editor.state.doc.textContent).toBe(text);
    expect(text.match(/aaa/g)).toHaveLength(1);
    expect(text.match(/bbb/g)).toHaveLength(1);
    // Letter by letter from here on, as people type.
    first.editor.commands.insertContent("c");
    second.editor.commands.insertContent("d");
    meet();
    await drawn();
    expect(second.editor.state.doc.textContent).toBe(first.editor.state.doc.textContent);
    expect(first.editor.state.doc.textContent).toHaveLength(text.length + 2);
  });

  test("Ctrl+Z still takes back only what this person did, and the new line with its text goes in one step", () => {
    const doc = new Y.Doc();
    receive(doc, el("paragraph", {}, txt("Budi")));
    const { editor } = mount(doc);
    editor.chain().setTextSelection(5).splitBlock().run();
    const f = () => doc.getXmlFragment("default");
    expect(textsPerBlock(f())).toEqual([1, 1]);
    editor.commands.undo();
    expect(f().length).toBe(1);
    expect(f().toString()).toBe("<paragraph>Budi</paragraph>");
    editor.commands.redo();
    expect(textsPerBlock(f())).toEqual([1, 1]);
  });

  test("an empty line from somebody else is left alone: filling it here too would make two texts", () => {
    const doc = new Y.Doc();
    const { editor } = mount(doc);
    receive(doc, el("paragraph"));
    expect(textsPerBlock(doc.getXmlFragment("default"))).toEqual([0]);
    expect(editor.isEditable).toBe(true);
  });
});
