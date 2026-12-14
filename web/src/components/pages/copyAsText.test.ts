import { expect, test } from "vitest";
import * as Y from "yjs";
import { copyAsText, pageText } from "./copyAsText";
import { BUDI, members, STRANGER } from "./pageTestkit";

const el = (name: string, attrs: Record<string, unknown> = {}, ...kids: (Y.XmlElement | Y.XmlText)[]) => {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string);
  e.insert(0, kids);
  return e;
};
const txt = (s: string, marks = {}) => {
  const t = new Y.XmlText();
  t.insert(0, s, marks);
  return t;
};
const p = (...kids: (Y.XmlElement | Y.XmlText)[]) => el("paragraph", {}, ...kids);
const page = (...kids: (Y.XmlElement | Y.XmlText)[]) => {
  const doc = new Y.Doc();
  doc.getXmlFragment("default").insert(0, kids);
  return doc;
};

const everything = () => [
  el("heading", { level: 1 }, txt("Rapat")),
  p(txt("Halo "), el("mention", { id: BUDI, label: "palsu" }), txt(", "), el("mention", { id: STRANGER }), txt(" dan "), txt("tebal", { bold: {} })),
  p(),
  p(txt("baris"), el("hardBreak"), txt("baru")),
  el("bulletList", {}, el("listItem", {}, p(txt("satu")), el("orderedList", { start: 3 }, el("listItem", {}, p(txt("tiga"))), el("listItem", {}, p(txt("empat"), el("hardBreak"), txt("lanjut")))))),
  el("taskList", {}, el("taskItem", { checked: true }, p(txt("selesai"))), el("taskItem", { checked: false }, p(txt("belum")))),
  el("blockquote", {}, p(txt("kata")), p(txt("mereka"))),
  el("codeBlock", {}, txt("if (a) {\n  b();\n}")),
  el("horizontalRule"),
  p(txt("akhir")),
];
const TEXT = `Rapat
Halo @Budi Santoso, @Anggota tidak dikenal dan tebal

baris
baru
- satu
  3. tiga
  4. empat
     lanjut
[x] selesai
[ ] belum
> kata
> mereka
if (a) {
  b();
}
---
akhir`;

test("the page as plain text: lists, tasks, quotes and code stay readable; names come from the members", () => {
  expect(copyAsText(page(...everything()), members)).toBe(TEXT);
  expect(copyAsText(new Y.Doc())).toBe("");
});

test("the same from the stored JSON (read mode, revisions)", () => {
  expect(
    pageText({ type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "A" }] }, { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "b " }, { type: "mention", attrs: { id: BUDI } }] }] }] }] }, members),
  ).toBe("A\n[x] b @Budi Santoso");
  expect(pageText(null)).toBe("");
});

test("what no editor can show does not stop it: every text is copied", () => {
  const doc = page(txt("di akar"), el("kartu", {}, p(txt("isi kartu"))), p(txt("biasa")));
  (doc.getXmlFragment("default") as unknown as Y.Array<unknown>).push([new Y.Map([["a", 1]])]);
  expect(copyAsText(doc)).toBe("di akar\nisi kartu\nbiasa");
  let at: Y.XmlFragment = page(p(txt("atas"))).getXmlFragment("default");
  const nested = at.doc!;
  for (let i = 0; i < 1_000; i++) {
    const quote = el("blockquote");
    at.push([quote]);
    at = quote;
  }
  expect(copyAsText(nested)).toContain("atas");
});

// {toString: 1} is a value that String() and Number() cannot turn into anything: they throw.
const HOSTILE = { toString: 1, valueOf: 1 };

test("attribute values that cannot be made a string or a number do not stop the copy", () => {
  const doc = page(
    p(el("mention", { id: HOSTILE })),
    el("orderedList", { start: HOSTILE }, el("listItem", {}, p(txt("satu")))),
  );
  expect(copyAsText(doc, members)).toBe("@Anggota tidak dikenal\n1. satu");
  expect(
    pageText({ type: "doc", content: [{ type: HOSTILE as never, content: [{ type: "text", text: "a" }] }, { type: "paragraph", content: [{ type: "mention", attrs: { id: HOSTILE as never } }] }, { type: "orderedList", attrs: { start: HOSTILE as never }, content: [{ type: "listItem", content: [{ type: "text", text: "b" }] }] }] }, members),
  ).toBe("a\n@Anggota tidak dikenal\n1. b");
});
