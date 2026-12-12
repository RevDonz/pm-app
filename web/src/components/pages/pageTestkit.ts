// Shared by pageSchema.test.tsx and PageContent.test.tsx: hostile input and an allow-list check of the DOM
// that shares no code with pageSchema.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Member } from "@/lib/types";

const RICHTEXT = path.resolve(import.meta.dirname, "../../../../api/internal/richtext");
/** A file of the Go normaliser (api/internal/richtext), the other side of the schema. */
export const goFile = (name: string) => readFileSync(path.join(RICHTEXT, name), "utf8");

export const BUDI = "01937a2c-1b2c-7d3e-8f40-123456789abc";
export const SARI = "01937a2c-1b2c-7d3e-8f40-123456789abd";
export const STRANGER = "01937a2c-1b2c-7d3e-8f40-ffffffffffff";
export const member = (id: string, name: string, color = "#5b4cf0"): Member => ({ id, name, handle: name.toLowerCase(), avatar_color: color, role: "member" });
export const members = new Map([[BUDI, member(BUDI, "Budi Santoso")], [SARI, member(SARI, "Sari", "#047857")]]);

/** In every attribute value the document supplies; must not be in any attribute of the DOM. */
export const EVIL = "jahat";
export const evilAttrs = {
  class: `fixed inset-0 ${EVIL}`, style: `position:fixed;--x:${EVIL}`, target: `_self_${EVIL}`, rel: `opener_${EVIL}`, id: `id-${EVIL}`,
  onclick: `alert('${EVIL}')`, onmouseover: `alert('${EVIL}')`, title: EVIL, src: `https://${EVIL}.example`, "data-x": EVIL, dir: EVIL, textAlign: EVIL,
  contenteditable: EVIL, HTMLAttributes: { class: EVIL }, nodeName: "iframe", autofocus: EVIL, formaction: `javascript:${EVIL}`,
};

/** Every link a document may try. From TestNormalizeLinks and TestSafePageHref (api/internal/richtext/pagedoc_test.go). */
const long = "https://contoh.co.id/" + "a".repeat(2048 - "https://contoh.co.id/".length);
const longRunes = "https://contoh.co.id/" + "é".repeat(2048 - "https://contoh.co.id/".length);
export const GO_KEPT = [
  "http://contoh.co.id", "https://contoh.co.id/a?b=c#d", "HTTPS://CONTOH.CO.ID", "HtTp://x.y", "mailto:tim@contoh.co.id",
  "MAILTO:a@b.c", long, longRunes, "https://contoh.co.id:8443/x",
  "https://contoh.co.id", "https://a.b/@nama?x=a@b#c@d", "http://a.b:8080/x?y=1#z", "mailto:a@b.c", "MaIlTo:a@b.c", "https://a.b/%22%3C%3E",
  "https://a.b/" + "x".repeat(2048 - "https://a.b/".length),
];
export const GO_REMOVED = [
  "javascript:x", "JaVaScRiPt:x", " javascript:x", "javascript :x", "java\tscript:x", "java\nscript:x", "\x01javascript:x",
  "javascript&#58;x", "&#106;avascript:x", "javascript&colon;x", "jav&#x61;script:x",
  "data:text/html,x", "DATA:text/html;base64,PHNjcmlwdD4=", "vbscript:x", "file:///etc/passwd", "ftp://x.y",
  "//evil", "/x", "x", "#a", "", " ", "https:", "https://", "https:\\\\evil", "https:evil", "mailto:", "http ://x",
  "https://contoh.co.id/ a", "https://x.y\u0000", long + "a", "javascript：x", "\u0085javascript:x",
  longRunes + "é", "http://:80", "https://:443/x", `https://x.y/"onmouseover="alert(1)`, "https://x.y/'a'", "https://x.y/<script>",
  "https://x.y/a>b", "https://x.y/`a`", `mailto:a@b.c"`,
  "javascript:alert(1)", 'https://a.b/"x', "https://a.b/'x", "https://a.b/<x", "https://a.b/>x", "https://a.b/`x", "https:///x",
  "https://a.b/\\x", "https://a.b/ x", "\x00https://a.b", "https://a.b/\x7f", "tel:123", "https://a.b/" + "x".repeat(2049 - "https://a.b/".length),
  // User info: the name in front of the @ is not where the link goes.
  "https://u@a.b/", "https://u:p@a.b", "https://contoh.co.id@jahat.example", "https://@a.b", "http://a@b@c.d/x", "https://ü@a.b", "https://\u202eu@a.b",
];

const ATTRS: Record<string, string[]> = {
  P: ["class"], H1: ["class"], H2: ["class"], H3: ["class"], UL: ["class", "data-type"], OL: ["class", "start"],
  LI: ["class", "data-type", "data-checked"], BLOCKQUOTE: ["class"], PRE: ["class"], CODE: ["class"], HR: ["class", "contenteditable"], BR: ["class"],
  STRONG: [], EM: [], S: [], A: ["class", "href", "rel", "target"],
  SPAN: ["class", "data-type", "data-id", "data-caret", "style", "contenteditable"],
  LABEL: ["contenteditable"], DIV: ["class", "style"], INPUT: ["type", "checked", "disabled", "aria-label"],
  IMG: ["class", "alt"], // ProseMirror's own cursor helper (ProseMirror-separator), never with a src
};

/** Throws unless everything under `root` is an element of the schema with its fixed attributes. */
export function expectSafeDom(root: Element) {
  const must = (ok: boolean, el: Element, what: string) => {
    if (!ok) throw new Error(`${what}: ${(el.cloneNode(false) as Element).outerHTML}`);
  };
  for (const el of root.querySelectorAll("*")) {
    const allowed = ATTRS[el.tagName];
    must(allowed !== undefined, el, "element outside the schema");
    for (const a of el.attributes) {
      must(allowed.includes(a.name), el, `attribute ${a.name}`);
      must(a.name === "aria-label" || !a.value.includes(EVIL), el, `document value in ${a.name}`);
    }
    if (el.hasAttribute("href")) {
      must(["http:", "https:", "mailto:"].includes((el as HTMLAnchorElement).protocol), el, "link");
      must(el.getAttribute("rel") === "noopener noreferrer nofollow" && el.getAttribute("target") === "_blank", el, "rel or target");
    }
    must(!/url|expression|fixed|--|@|</i.test(el.getAttribute("style") ?? ""), el, "style");
    must(el.tagName !== "IMG" || el.className === "ProseMirror-separator", el, "image");
  }
}
