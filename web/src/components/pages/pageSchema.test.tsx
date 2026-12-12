import type { HocuspocusProvider } from "@hocuspocus/provider";
import { Editor, getSchema } from "@tiptap/core";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { isAllowedPageHref, pageExtensions } from "./pageSchema";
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
  const host = document.createElement("div");
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: pageExtensions({
      members: () => m, placeholder: "Mulai menulis…",
      collaboration: { document: document_, provider: { awareness } as unknown as HocuspocusProvider, user: { id: ME, name: "Sari", color: "#047857" } },
    }),
    ...over,
  });
  cleanup.push(() => {
    editor.destroy();
    awareness.destroy();
    host.remove();
  });
  return { editor, awareness, host };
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
    expect(go).toContain("MaxPageDocDepth = 64");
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
    for (const h of ["https://a.b/%zz", "https://a.b/#%g1", "https://%41.b/", "https://a.b:8x/", "https://[::1", "mailto:/a@b.c", "mailto:?subject=x", "mailto:#x", "https://\ud800.b", "https://a.b/\ud800", "https:/a.b", "https://?x", "https://#x", "https://@", "https://a{b}.c"]) {
      expect(isAllowedPageHref(h), JSON.stringify(h)).toBe(false);
    }
    for (const h of ["https://[::1]:8080/x", "https://a.b?x=%zz", "https://u@a.b/", "https://bücher.example/ß", "mailto:a@b.c?subject=Halo%20tim", "https://a.b/%C3%A9#bagian-2"]) {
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

    // A well-formed position that points at a type no page has: no carets then, but the text goes on.
    const map = new Y.Map();
    const from = new Y.Doc();
    Y.applyUpdate(from, Y.encodeStateAsUpdate(doc));
    (from.getXmlFragment("default").get(0) as Y.XmlElement).insert(1, [map as unknown as Y.XmlText]);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(from), "remote");
    const at = { type: { client: map._item!.id.client, clock: map._item!.id.clock } };
    receiveAwareness(awareness, { user: { id: BUDI, name: "x", color: "#ff0000" }, cursor: { anchor: at, head: at } });
    await drawn();
    receive(doc, el("paragraph", {}, txt("baris tiga")));
    expect(host.textContent).toContain("baris tiga");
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
