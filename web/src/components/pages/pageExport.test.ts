import { describe, expect, test } from "vitest";
import type { Json, Member } from "@/lib/types";
import { fileName, toMarkdown, toPlainText } from "./pageExport";

const BUDI = "01937a2c-1b2c-7d3e-8f40-00000000000b";
const members = new Map<string, Member>([[BUDI, { id: BUDI, name: "Budi *S*" } as Member]]);

type N = Record<string, unknown>;
const t = (text: string, ...marks: (string | N)[]): N => ({ type: "text", text, ...(marks.length ? { marks: marks.map((m) => (typeof m === "string" ? { type: m } : m)) } : {}) });
const link = (href: unknown): N => ({ type: "link", attrs: { href } });
const node = (type: string, content?: N[], attrs?: N): N => ({ type, ...(content ? { content } : {}), ...(attrs ? { attrs } : {}) });
const p = (...c: N[]) => node("paragraph", c);
const li = (...c: N[]) => node("listItem", c);
const task = (checked: unknown, ...c: N[]) => node("taskItem", c, { checked });
const doc = (...c: N[]) => node("doc", c) as unknown as Json;

/** The Markdown below the title. */
const md = (...blocks: N[]) => toMarkdown("J", doc(...blocks), members).replace(/^# J\n\n?/, "").replace(/\n$/, "");
const txt = (...blocks: N[]) => toPlainText("J", doc(...blocks), members).replace(/^J\n\n?/, "").replace(/\n$/, "");

describe("toMarkdown", () => {
  test("the title is the H1, also without content", () => {
    expect(toMarkdown("Notulen", null, members)).toBe("# Notulen\n");
    expect(toMarkdown("a # *b*\n<i> #", doc(p(t("x"))), members)).toBe("# a # \\*b\\* \\<i\\> \\#\n\nx\n");
  });

  test("headings, paragraphs, quote, rule", () => {
    const h = (level: unknown, s: string) => node("heading", [t(s)], { level });
    expect(md(h(1, "A"), h(2, "B"), h(3, "C"), h("9", "D"), p(t("teks")), node("blockquote", [p(t("q1")), p(t("q2"))]), node("horizontalRule"))).toBe(
      "# A\n\n## B\n\n### C\n\n# D\n\nteks\n\n> q1\n>\n> q2\n\n___",
    );
  });

  test("bullet, ordered and task lists, nested", () => {
    expect(md(node("bulletList", [li(p(t("a")), node("orderedList", [li(p(t("b"))), li(p(t("c")))], { start: 9 })), li(p(t("d")))]))).toBe(
      "- a\n\n  9. b\n  10. c\n- d",
    );
    expect(md(node("bulletList", [li(p(t("a")), node("bulletList", [li(p(t("b")))]))]))).toBe("- a\n  - b");
    expect(md(node("taskList", [task(true, p(t("sudah"))), task("yes", p(t("belum")), node("taskList", [task(false, p(t("anak")))]))]))).toBe(
      "- [x] sudah\n- [ ] belum\n  - [ ] anak",
    );
    expect(md(node("orderedList", [li(p(t("x")), p(t("y")))], { start: -4 }))).toBe("1. x\n\n   y");
  });

  test("two lists in a row do not merge", () => {
    const list = node("bulletList", [li(p(t("a")))]);
    expect(md(list, list)).toBe("- a\n\n* a");
  });

  test("marks nest, keep spaces outside and survive punctuation", () => {
    expect(md(p(t("a "), t("tebal ", "bold"), t("miring", "italic"), t(" "), t("coret", "strike")))).toBe("a **tebal** *miring* ~~coret~~");
    expect(md(p(t("a ", "italic"), t("b", "italic", "bold"), t(" c", "italic")))).toBe("*a **b** c*");
    expect(md(p(t("Catatan:", "bold"), t("lanjut")))).toBe("**Catatan:**&#108;anjut");
    expect(md(p(t("kata"), t("(x)", "bold")))).toBe("kat&#97;**(x)**");
    expect(md(p(t("a", "bold", "italic"), t("b")))).toBe("***a***b");
  });

  test("emphasis that begins or ends with a link, against a letter", () => {
    expect(md(p(t("kata"), t("x", link("https://a.test"), "bold"), t(" y", "bold")))).toBe("kat&#97;**[x](https://a.test) y**");
    expect(md(p(t("y ", "bold"), t("x", link("https://a.test"), "bold"), t("kata")))).toBe("**y [x](https://a.test)**&#107;ata");
  });

  test("code spans survive backticks and are not escaped", () => {
    expect(md(p(t("a_*b", "code")))).toBe("`a_*b`");
    expect(md(p(t("x ` y", "code")))).toBe("``x ` y``");
    expect(md(p(t("`x``", "code")))).toBe("``` `x`` ```");
    expect(md(p(t("x", "code", "bold")))).toBe("**`x`**");
  });

  test("code blocks: the fence is longer than any in the code, nothing is escaped", () => {
    const code = (s: string, language?: unknown) => node("codeBlock", [t(s)], { language });
    expect(md(code("a *b* <c>\n  d", "go"))).toBe("```go\na *b* <c>\n  d\n```");
    expect(md(code("```\nx\n````", "js`\n# evil"))).toBe("`````\n```\nx\n````\n`````");
    expect(md(node("bulletList", [li(p(t("a")), code("1\n\n2"))]))).toBe("- a\n\n  ```\n  1\n\n  2\n  ```");
  });

  test("links: only http, https and mailto", () => {
    expect(md(p(t("situs", link("https://a.test/x_(1)?q=1&copy;=2"))))).toBe("[situs](<https://a.test/x_(1)?q=1&amp;copy;=2>)");
    expect(md(p(t("surat", link("mailto:a@b.test"))))).toBe("[surat](mailto:a@b.test)");
    expect(md(p(t("Halo!"), t("ini", link("https://a.test"))))).toBe("Halo\\![ini](https://a.test)");
    expect(md(p(t("a", link("https://a.test")), t("b", link("https://a.test"), "bold")))).toBe("[a**b**](https://a.test)");
    for (const href of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "//a.test", "https://u@a.test", "https://a.test/) x", null, 7, {}])
      expect(md(p(t("jahat", link(href))))).toBe("jahat");
  });

  test("mentions as @Name", () => {
    const mention = (id: unknown) => node("mention", undefined, { id });
    expect(md(p(t("hai "), mention(BUDI), t(" & "), mention({ toString: null })))).toBe("hai @Budi \\*S\\* \\& @Anggota tidak dikenal");
  });

  test("hard breaks, also inside marks; a trailing one is dropped", () => {
    const br = node("hardBreak");
    expect(md(p(t("a"), br, t("- b"), br, br))).toBe("a\\\n\\- b");
    expect(md(p(t("a", "bold"), br, t("b", "bold")))).toBe("**a**\\\n**b**");
    expect(md(node("heading", [t("a"), br, t("b")], { level: 2 }))).toBe("## a b");
    expect(md(node("bulletList", [li(p(t("a"), br, t("b")))]))).toBe("- a\\\n  b");
  });

  test.each([
    ["# bukan judul", "\\# bukan judul"],
    ["- bukan daftar", "\\- bukan daftar"],
    ["+ tidak", "\\+ tidak"],
    ["* tidak", "\\* tidak"],
    ["1. tidak", "1\\. tidak"],
    ["2) tidak", "2\\) tidak"],
    ["> bukan kutipan", "\\> bukan kutipan"],
    ["---", "\\---"],
    ["===", "\\==="],
    ["~~~", "\\~\\~\\~"],
    ["```", "\\`\\`\\`"],
    ["a | b", "a \\| b"],
    ["<script>alert(1)</script>", "\\<script\\>alert(1)\\</script\\>"],
    ["![x](javascript:1)", "!\\[x\\](javascript:1)"],
    ["&lt; snake_case \\n", "\\&lt; snake\\_case \\\\n"],
    ["    bukan kode", "&#32;   bukan kode"],
    ["\tbukan kode", "&#9;bukan kode"],
    ["versi 1.5 - 2.0 #3", "versi 1.5 - 2.0 #3"],
    ["a\n# b", "a\\\n\\# b"],
    ["nul\u0000\u0001\u0003x\r\ny", "nulx\\\ny"],
  ])("plain text stays plain: %j", (plain, out) => {
    expect(md(p(t(plain)))).toBe(out);
  });

  test("very many backticks, very long runs of spaces", () => {
    expect(() => md(node("codeBlock", [t("` ".repeat(200_000))]))).not.toThrow();
    const long = `a${" ".repeat(100_000)}a`;
    const start = performance.now();
    expect(md(p(t(long, "bold")))).toBe(`**${long}**`);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("hostile shapes do not throw and keep their text", () => {
    let deep: N = p(t("dalam"));
    for (let i = 0; i < 20_000; i++) deep = node("blockquote", [deep]);
    expect(() => md(deep)).not.toThrow();
    expect(md(node("table", [node("tableRow", [node("tableCell", [p(t("sel"))])])]), node("x", [t("lepas")]))).toBe("sel\n\nlepas");
    for (const content of [null, 1, "x", [], {}, { type: "doc", content: "x" }, { type: "doc", content: [null, 3, { type: "text", text: 5 }, { type: "paragraph", content: {}, marks: 1 }] }])
      expect(toMarkdown("J", content as Json, members)).toBe("# J\n");
    expect(md(p({ type: "text", text: "x", marks: "bold" }, { type: "text", text: "y", marks: [null, { type: "__proto__" }] }))).toBe("xy");
  });
});

describe("toPlainText", () => {
  test("title, blank line, then the text with markers, tasks, links and mentions", () => {
    expect(
      toPlainText(
        "Notulen é",
        doc(
          node("heading", [t("Agenda")], { level: 1 }),
          p(t("lihat "), t("si", link("https://a.test")), t("tus", link("https://a.test"), "bold"), t(" oleh "), node("mention", undefined, { id: BUDI })),
          node("bulletList", [li(p(t("a")))]),
          node("orderedList", [li(p(t("b")))], { start: 3 }),
          node("taskList", [task(true, p(t("c"))), task(false, p(t("d")))]),
          node("codeBlock", [t("if a < b {\n\t*p = `x`\n}")]),
        ),
        members,
      ),
    ).toBe("Notulen é\n\nAgenda\nlihat situs (https://a.test) oleh @Budi *S*\n- a\n3. b\n[x] c\n[ ] d\nif a < b {\n\t*p = `x`\n}\n");
  });

  test("a link whose text is the address says it once; other schemes are only text", () => {
    expect(txt(p(t("https://a.test", link("https://a.test"))))).toBe("https://a.test");
    expect(txt(p(t("a@b.test", link("mailto:a@b.test"))))).toBe("a@b.test");
    expect(txt(p(t("surat", link("mailto:a@b.test"))))).toBe("surat (mailto:a@b.test)");
    expect(txt(p(t("jahat", link("javascript:alert(1)"))))).toBe("jahat");
    expect(txt(p(t("a\u0000b\u001bc")))).toBe("abc");
  });

  test("empty and hostile content", () => {
    expect(toPlainText("J", null, members)).toBe("J\n");
    expect(toPlainText("a\nb", { type: "doc", content: [null, 4] } as unknown as Json, members)).toBe("a b\n");
    let deep: N = p(t("dalam"));
    for (let i = 0; i < 20_000; i++) deep = node("blockquote", [deep]);
    expect(() => txt(deep)).not.toThrow();
  });
});

test.each([
  ["Notulen rapat", "Notulen rapat.md"],
  ["", "Tanpa judul.md"],
  ["  ...  ", "Tanpa judul.md"],
  ["../../etc/passwd", "etc passwd.md"],
  ['a<b>:c"d|e?f*g\\h', "a b c d e f g h.md"],
  [".env", "env.md"],
  ["x\u202egpj.exe\u0000\n", "xgpj.exe.md"],
  ["CON", "_CON.md"],
  ["com1.catatan", "_com1.catatan.md"],
  ["Rapat 👨‍👩‍👧", "Rapat 👨‍👩‍👧.md"],
])("fileName(%j)", (title, name) => {
  expect(fileName(title, "md")).toBe(name);
});

test("fileName is cut to what a file system takes, without breaking a character", () => {
  const name = fileName("😀".repeat(200), "txt");
  expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(155);
  expect(name).toMatch(/^(😀)+\.txt$/u);
});
