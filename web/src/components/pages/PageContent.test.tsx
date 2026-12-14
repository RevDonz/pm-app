import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Json } from "@/lib/types";
import { PageContent } from "./PageContent";
import { BUDI, EVIL, evilAttrs, expectSafeDom, GO_KEPT, GO_REMOVED, goFile, member, members, SARI, STRANGER } from "./pageTestkit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
});
function show(content: Json | null, m = members) {
  act(() => root.render(<PageContent content={content} members={m} />));
  return box;
}
const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const t = (text: string, ...marks: unknown[]) => ({ type: "text", text, ...(marks.length ? { marks } : {}) });
const link = (href: unknown, more = {}) => ({ type: "link", attrs: { href, ...more } });
const texts = (sel: string) => [...box.querySelectorAll(sel)].map((e) => e.textContent);

test("hostile JSON renders without javascript:/data: hrefs, class/style/on* attributes, iframes, or the fake mention label", () => {
  // The Go normaliser's own hostile document, as it comes in: the web must hold without Go.
  show(JSON.parse(goFile("testdata/pagedoc/hostile.json")));
  expectSafeDom(box);
  expect(box.textContent).not.toContain("Admin palsu");
  for (const kept of ["klik di sini", "tautan aman", "isi iframe", "sel satu", "judul tujuh", "kutip", "@Budi Santoso"]) expect(box.textContent).toContain(kept);

  // The same attacks on nodes that do fit the schema.
  show(
    doc(
      { ...p(t("a", { type: "bold", attrs: evilAttrs }), t("b", link("javascript:alert(1)", evilAttrs)), t("c", link("data:text/html,x")), t("d", link("https://contoh.co.id", evilAttrs)), { type: "mention", attrs: { ...evilAttrs, id: BUDI, label: "Admin palsu", mentionSuggestionChar: "<" } }), attrs: evilAttrs },
      { type: "heading", attrs: { ...evilAttrs, level: `1 ${EVIL}` }, content: [t("judul")] },
      { type: "orderedList", attrs: { ...evilAttrs, start: EVIL, type: EVIL }, content: [{ type: "listItem", attrs: evilAttrs, content: [p(t("satu"))] }] },
      { type: "taskList", attrs: evilAttrs, content: [{ type: "taskItem", attrs: { ...evilAttrs, checked: EVIL }, content: [p(t("tugas"))] }] },
      { type: "codeBlock", attrs: { ...evilAttrs, language: `"><script>${EVIL}` }, content: [t("kode")] },
      { type: "blockquote", attrs: evilAttrs, content: [p(t("kutip"))] },
      { type: "horizontalRule", attrs: evilAttrs },
    ),
  );
  expectSafeDom(box);
  expect(box.querySelectorAll("h1")).toHaveLength(1);
  expect(box.querySelectorAll("a[href]")).toHaveLength(1);
  expect(box.textContent).toBe("abcd@Budi Santosojudulsatutugaskodekutip");
});

test("a mention renders the member's current name from its id; unknown id → 'Anggota tidak dikenal'", () => {
  const content = doc(p({ type: "mention", attrs: { id: BUDI, label: "Admin palsu" } }, t(" "), { type: "mention", attrs: { id: STRANGER, label: "Admin palsu" } }));
  show(content);
  expect(texts("[data-type=mention]")).toEqual(["@Budi Santoso", "@Anggota tidak dikenal"]);
  show(content, new Map([[BUDI, member(BUDI, "Budi S. <b>")]]));
  expect(texts("[data-type=mention]")).toEqual(["@Budi S. <b>", "@Anggota tidak dikenal"]);
  for (const id of [null, 7, "", "bukan-uuid", [BUDI], { id: BUDI }, "__proto__"]) {
    show(doc(p({ type: "mention", attrs: { id, label: "Admin palsu" } })));
    expect(box.textContent).toBe("@Anggota tidak dikenal");
    expect(box.querySelector("[data-id]")).toBeNull();
  }
});

test("links get rel='noopener noreferrer nofollow' and target _blank whatever the document says", () => {
  show(doc(p(t("x", link("https://contoh.co.id/a", { rel: "opener", target: "_self", class: "x" })))));
  const a = box.querySelector("a")!;
  expect([a.getAttribute("href"), a.getAttribute("rel"), a.getAttribute("target")]).toEqual(["https://contoh.co.id/a", "noopener noreferrer nofollow", "_blank"]);
});

test("a link outside the allow-list is only text", () => {
  for (const href of [...GO_REMOVED, null, undefined, 7, ["https://contoh.co.id"], { href: "https://contoh.co.id" }]) {
    show(doc(p(t("teks", link(href)))));
    expect(box.querySelector("a"), JSON.stringify(href)).toBeNull();
    expect(box.textContent).toBe("teks");
  }
  for (const href of GO_KEPT) {
    show(doc(p(t("teks", link(href)))));
    expect(box.querySelector("a")?.getAttribute("href")).toBe(href);
  }
});

test("a document that does not fit the schema renders its text as paragraphs", () => {
  show(
    doc(
      p(t("awal", { type: "bold" })),
      { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p(t("sel satu"))] }, { type: "tableCell", content: [p(t("sel dua"))] }] }] },
      { type: "bulletList", content: [p(t("bukan butir")), { type: "listItem" }] },
      { type: "listItem", content: [p(t("butir lepas"))] },
      { type: "codeBlock", content: [t("tebal", { type: "bold" }), { type: "hardBreak" }, { type: "mention", attrs: { id: SARI } }] },
      t("teks lepas"),
      null, 7, "x",
      p(t("akhir")),
    ),
  );
  expect(texts("p")).toEqual(["awal", "sel satu", "sel dua", "bukan butir", "butir lepas", "tebal@Sari", "teks lepas", "akhir"]);
  expect(box.querySelectorAll("ul, table, pre")).toHaveLength(0);
  expect(box.querySelectorAll("p br")).toHaveLength(1);
  expect(texts("strong")).toEqual(["awal"]); // only the part that does not fit loses its form
  expectSafeDom(box);
});

test("input that is no document renders its text, or nothing", () => {
  for (const junk of [null, undefined, 7, "x", [], {}, { type: "doc" }, { type: "doc", content: "x" }, { type: "doc", content: [{ type: "paragraph", content: {} }] }]) {
    show(junk as Json);
    expect(box.textContent).toBe("");
  }
  show({ type: "kotak", content: [p(t("isi kotak"))] });
  expect(texts("p")).toEqual(["isi kotak"]);
  // Deeper than Go ever stores: no stack overflow.
  let deep: unknown = t("dasar");
  for (let i = 0; i < 50_000; i++) deep = { type: "blockquote", content: [deep] };
  show(doc(p(t("atas")), deep));
  expect(box.textContent).toBe("atas");
});

test("the text of a misfit block is kept down to the deepest level Go stores, 64", () => {
  // The document is level 1, the box level 2, so `boxes` boxes put the text at level boxes + 2.
  const boxed = (boxes: number) => {
    let inner: unknown = t(`level ${boxes + 2}`);
    for (let i = 0; i < boxes; i++) inner = { type: "kotak", content: [inner] };
    return inner;
  };
  show(doc(boxed(62), boxed(63)));
  expect(texts("p")).toEqual(["level 64"]);
});

test("numbers and flags are the normaliser's: level 1–3, start 1–100000, checked only for true, plain language names", () => {
  const h = (level: unknown) => ({ type: "heading", attrs: { level }, content: [t("x")] });
  show(doc(h(1), h(2), h(3), h(7), h(0), h("2"), h(2.9), h(null), h(Number.NaN)));
  expect([...box.querySelectorAll("h1, h2, h3")].map((e) => e.tagName)).toEqual(["H1", "H2", "H3", "H3", "H1", "H1", "H2", "H1", "H1"]);

  const ol = (start: unknown) => ({ type: "orderedList", attrs: { start }, content: [{ type: "listItem", content: [p(t("x"))] }] });
  show(doc(ol(1), ol(5), ol(100_000), ol(100_001), ol(0), ol(-3), ol(1.5), ol("5"), ol(null)));
  expect([...box.querySelectorAll("ol")].map((e) => e.getAttribute("start"))).toEqual([null, "5", "100000", null, null, null, null, null, null]);

  const task = (checked: unknown) => ({ type: "taskItem", attrs: { checked }, content: [p(t("x"))] });
  show(doc({ type: "taskList", content: [task(true), task(false), task("yes"), task(1), task({})] }));
  const boxes = [...box.querySelectorAll<HTMLInputElement>("input")];
  expect(boxes.map((b) => b.checked)).toEqual([true, false, false, false, false]);
  expect(boxes.every((b) => b.disabled && b.type === "checkbox")).toBe(true);

  const code = (language: unknown) => ({ type: "codeBlock", attrs: { language }, content: [t("x")] });
  show(doc(code("go"), code("c++"), code("JavaScript"), code("a b"), code("x".repeat(21)), code(["go"])));
  expect([...box.querySelectorAll("pre > code")].map((e) => e.getAttribute("class"))).toEqual(["language-go", "language-c++", null, null, null, null]);
});

test("bold and code on the same text (two people formatting at once) keep the page's form", () => {
  show(doc({ type: "heading", attrs: { level: 2 }, content: [t("judul", { type: "code" }, { type: "bold" }, link("https://contoh.co.id"))] }));
  expect(box.querySelector("h2 strong, h2 code")?.textContent).toBe("judul");
  expect(box.querySelector("h2 a")).not.toBeNull();
});

test("the Go normaliser's allowed document keeps its whole form", () => {
  const allowed = JSON.parse(goFile("testdata/pagedoc/allowed.json"));
  show(allowed);
  expectSafeDom(box);
  const html = box.innerHTML;
  for (const tag of ["<h1", "<h2", "<h3", "<ul", "<ol", "<blockquote", "<pre", "<hr", "<br", "<strong", "<em", "<s>", "<code", "<a ", "data-type=\"taskList\"", "data-type=\"mention\""]) expect(html).toContain(tag);
});
