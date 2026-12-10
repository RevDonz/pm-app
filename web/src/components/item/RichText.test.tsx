import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { RichText } from "./RichText";

const doc = (...content: unknown[]) => ({ type: "doc", content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const t = (text: string, marks?: unknown[]) => ({ type: "text", text, ...(marks ? { marks } : {}) });
const html = (d: unknown) => renderToStaticMarkup(<RichText doc={d} />);

describe("RichText", () => {
  test("paragraphs, marks and mentions", () => {
    const out = html(doc(p(t("Halo "), t("tebal", [{ type: "bold" }]), t(" "), { type: "mention", attrs: { id: "u1", label: "budi" } })));
    expect(out).toContain("<p");
    expect(out).toContain("<strong>tebal</strong>");
    expect(out).toContain("@budi");
  });

  test("text is escaped, never injected as markup", () => {
    const out = html(doc(p(t('<img src=x onerror="alert(1)"><script>x</script>'))));
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;img");
  });

  test("only http(s) and mailto links are links", () => {
    const link = (href: string) => html(doc(p(t("klik", [{ type: "link", attrs: { href } }]))));
    expect(link("https://contoh.id/x")).toContain('href="https://contoh.id/x"');
    expect(link("https://contoh.id/x")).toContain("noopener");
    expect(link("javascript:alert(1)")).not.toContain("href");
    expect(link("data:text/html,x")).not.toContain("href");
  });

  test("lists, code and unknown nodes degrade to their content", () => {
    const out = html(
      doc(
        { type: "bulletList", content: [{ type: "listItem", content: [p(t("satu"))] }] },
        { type: "codeBlock", content: [t("a < b")] },
        { type: "futureNode", content: [p(t("tetap tampil"))] },
      ),
    );
    expect(out).toContain("<ul");
    expect(out).toContain("<li");
    expect(out).toContain("<pre");
    expect(out).toContain("a &lt; b");
    expect(out).toContain("tetap tampil");
  });

  test("a missing or malformed document renders nothing", () => {
    expect(html(null)).toBe("");
    expect(html("x")).toBe("");
  });
});
