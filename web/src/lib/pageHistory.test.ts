import { describe, expect, test } from "vitest";
import { pageText, revisionTime } from "./pageHistory";
import type { Json, Member } from "./types";

const BUDI = "01937a2c-1b2c-7d3e-8f40-123456789abc";
const members = new Map([[BUDI, { id: BUDI, name: "Budi", handle: "budi", avatar_color: "#000000", role: "member" } as Member]]);
const now = Date.parse("2026-12-16T03:00:00Z");

test("revisionTime: day and time in WIB; the year only when it is another one", () => {
  expect(revisionTime("2026-12-15T07:00:00Z", now)).toBe("Sel 15 Des, 14.00");
  expect(revisionTime("2026-12-15T17:05:00Z", now)).toBe("Rab 16 Des, 00.05");
  expect(revisionTime("2025-12-31T16:59:00Z", now)).toBe("Rab 31 Des 2025, 23.59");
  expect(revisionTime("bukan tanggal", now)).toBe("");
});

describe("pageText", () => {
  const t = (text: string) => ({ type: "text", text });
  const p = (...content: unknown[]) => ({ type: "paragraph", content });
  const text = (...content: unknown[]) => pageText({ type: "doc", content } as Json, members);

  test("blocks with a blank line between them, mentions by their current name, line breaks kept", () => {
    expect(
      text(
        { type: "heading", attrs: { level: 1 }, content: [t("Rapat")] },
        p(t("Halo "), { type: "mention", attrs: { id: BUDI, label: "Admin palsu" } }, t(","), { type: "hardBreak" }, t("apa kabar?")),
        p(),
        { type: "codeBlock", content: [t("a\n  b")] },
        { type: "horizontalRule" },
        { type: "blockquote", content: [p(t("kutip"))] },
      ),
    ).toBe("Rapat\n\nHalo @Budi,\napa kabar?\n\na\n  b\n\nkutip");
  });

  test("lists keep their marks, numbers, ticks and nesting", () => {
    const li = (...content: unknown[]) => ({ type: "listItem", content });
    const task = (checked: unknown, ...content: unknown[]) => ({ type: "taskItem", attrs: { checked }, content });
    expect(
      text(
        { type: "bulletList", content: [li(p(t("satu")), { type: "orderedList", attrs: { start: 3 }, content: [li(p(t("tiga"))), li(p(t("empat")))] }), li(p(t("dua")))] },
        { type: "taskList", content: [task(true, p(t("beres"))), task(false, p(t("belum")))] },
      ),
    ).toBe("- satu\n  3. tiga\n  4. empat\n- dua\n\n[x] beres\n[ ] belum");
  });

  test("odd content never throws: unknown nodes give their text, an unknown mention its neutral name, too deep is cut", () => {
    expect(text({ type: "iframe", content: [t("isi")] }, 7, null, { type: "text", text: 5 }, p({ type: "mention", attrs: null }))).toBe("isi\n\n@Anggota tidak dikenal");
    for (const c of [null, 7, "x", [], {}, { type: "doc" }, { type: "doc", content: "x" }]) expect(pageText(c as Json, members)).toBe("");
    let deep: unknown = p(t("dalam"));
    for (let i = 0; i < 20_000; i++) deep = { type: "blockquote", content: [deep] };
    expect(text(deep, p(t("atas")))).toBe("atas");
  });
});
