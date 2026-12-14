import { expect, test } from "vitest";
import { parseInline, parseMarkdown } from "./markdown";

test("headings, paragraphs, tables and fenced code", () => {
  const src = "**Header**\n\n| A | B |\n| --- | --- |\n| `x | y` | p \\| q |\n| | z |\n\nsatu\ndua\n\n```go\nif a {\n\n\t**b** | c\n}\n```\n";
  const text = (t: string) => [{ type: "text", text: t }];
  expect(parseMarkdown(src)).toEqual([
    { type: "heading", text: "Header" },
    { type: "table", head: [text("A"), text("B")], rows: [[[{ type: "code", text: "x | y" }], text("p | q")], [[], text("z")]] },
    { type: "paragraph", children: text("satu dua") },
    { type: "code", lang: "go", text: "if a {\n\n\t**b** | c\n}" },
  ]);
});

test("code and bold inline; HTML stays text", () => {
  expect(parseInline("a `**b**` **c `d`** <img src=x>")).toEqual([
    { type: "text", text: "a " },
    { type: "code", text: "**b**" },
    { type: "text", text: " " },
    { type: "bold", children: [{ type: "text", text: "c " }, { type: "code", text: "d" }] },
    { type: "text", text: " <img src=x>" },
  ]);
});

test("an unclosed fence and a lone pipe line are kept", () => {
  expect(parseMarkdown("```\nabc")).toEqual([{ type: "code", lang: "", text: "abc" }]);
  expect(parseMarkdown("| bukan tabel")).toEqual([{ type: "paragraph", children: [{ type: "text", text: "| bukan tabel" }] }]);
});
