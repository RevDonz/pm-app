// The open page as a file: Markdown and plain text. The content is the editor document as JSON; every value in it
// is hostile (see pageSchema.ts), also its shape.

import type { Json, Member } from "@/lib/types";
import { pageText } from "./copyAsText";
import { MAX_PAGE_DEPTH } from "./pageGuard";
import { codeLanguage, headingLevel, isAllowedPageHref, listStart, mentionId, UNKNOWN_MEMBER } from "./pageSchema";

interface Raw {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown> | null;
  content?: unknown;
  marks?: unknown;
}

type Members = ReadonlyMap<string, Member>;

const asRaw = (v: unknown): Raw => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : {});
const kids = (n: Raw): Raw[] => (Array.isArray(n.content) ? n.content.map(asRaw) : []);
const isInline = (n: Raw) => n.type === "text" || n.type === "hardBreak" || n.type === "mention";
/** Line ends as "\n"; other control characters are not text. */
const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const oneLine = (s: string) => clean(s).replace(/\n/g, " ").trim();
const mentionText = (n: Raw, members: Members) => `@${oneLine(String(members.get(mentionId(n.attrs?.id) ?? "")?.name ?? UNKNOWN_MEMBER))}`;
const tooDeep = (depth: number) => depth > 2 * MAX_PAGE_DEPTH;

/** The address of a node's link mark, if it may be one. */
function hrefOf(n: Raw): string | null {
  const link = Array.isArray(n.marks) ? n.marks.map(asRaw).find((m) => m.type === "link") : undefined;
  const href = link?.attrs?.href;
  return typeof href === "string" && isAllowedPageHref(href) ? href : null;
}

// --- Markdown: inline

interface Run {
  text: string;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  href: string | null;
}

/** Marks that nest around others. Code is not one: it is the innermost, its text is not Markdown. */
const WRAPPING = ["href", "bold", "italic", "strike"] as const;
type Wrapping = (typeof WRAPPING)[number];
const DELIMITER = { bold: "**", italic: "*", strike: "~~" };

// Marks in the output until the line is complete (control characters are gone from the text).
const OPEN = "\u0001";
const CLOSE = "\u0002";
const LINK = "\u0003";

const escapeText = (s: string) => s.replace(/[\\`*_[\]<>&~|]/g, "\\$&");

function codeSpan(s: string): string {
  const used = new Set((s.match(/`+/g) ?? []).map((r) => r.length));
  let n = 1;
  while (used.has(n)) n++;
  const fence = "`".repeat(n);
  const pad = s.startsWith("`") || s.endsWith("`") || (s.startsWith(" ") && s.endsWith(" ") && s.trim() !== "") ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** The lines of a run of inline nodes (a hard break ends one), each as runs of equally marked text. */
function inlineLines(nodes: Raw[], members: Members): Run[][] {
  const lines: Run[][] = [[]];
  const add = (run: Run) => {
    const line = lines[lines.length - 1];
    const last = line[line.length - 1];
    if (last && WRAPPING.every((m) => last[m] === run[m]) && last.code === run.code) last.text += run.text;
    else line.push(run);
  };
  for (const n of nodes) {
    if (n.type === "hardBreak") {
      lines.push([]);
      continue;
    }
    const text = n.type === "mention" ? mentionText(n, members) : typeof n.text === "string" ? clean(n.text) : "";
    const marks = new Set(Array.isArray(n.marks) ? n.marks.map((m) => asRaw(m).type) : []);
    const run = { bold: marks.has("bold"), italic: marks.has("italic"), strike: marks.has("strike"), code: marks.has("code"), href: hrefOf(n) };
    text.split("\n").forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) add({ ...run, text: part });
    });
  }
  return lines;
}

/** `[text](destination)`: a destination with brackets goes between < >, which an allowed address cannot hold. */
function linkTo(text: string, href: string): string {
  const to = href.replace(/&(?=#?\w+;)/g, "&amp;"); // else read as an entity
  return `${LINK}[${text}](${/[()]/.test(to) ? `<${to}>` : to})`;
}

/** Nests the marks: of those that start here, the one that reaches furthest goes outside. */
function wrap(runs: Run[], used: ReadonlySet<Wrapping>): string {
  let out = "";
  for (let i = 0; i < runs.length; ) {
    let mark: Wrapping | null = null;
    let end = i + 1;
    for (const m of WRAPPING) {
      if (used.has(m) || !runs[i][m]) continue;
      let j = i + 1;
      while (j < runs.length && runs[j][m] === runs[i][m]) j++;
      if (mark === null || j > end) [mark, end] = [m, j];
    }
    if (mark === null) {
      out += runs[i].code ? codeSpan(runs[i].text) : escapeText(runs[i].text);
    } else {
      const inner = wrap(runs.slice(i, end), new Set([...used, mark]));
      if (mark === "href") out += linkTo(inner, runs[i].href!);
      else {
        // Spaces stay outside: "** a**" is not bold.
        // Not by one regular expression: that takes quadratic time on a long run of spaces.
        const core = inner.trim();
        const before = inner.slice(0, inner.length - inner.trimStart().length);
        const after = inner.slice(before.length + core.length);
        out += core ? `${before}${OPEN}${DELIMITER[mark]}${core}${CLOSE}${DELIMITER[mark]}${after}` : inner;
      }
    }
    i = end;
  }
  return out;
}

const entity = (c: string) => `&#${c.codePointAt(0)};`;

/**
 * One line of inline Markdown. "kata**(x)**" and "**a:**b" are no emphasis (CommonMark "flanking"): there the
 * letter outside is written as an entity, which counts as punctuation.
 */
function markdownLine(runs: Run[]): string {
  return wrap(runs, new Set())
    .replace(/([\p{L}\p{N}])((?:\u0001(?:\*\*|\*(?!\*)|~~))+)(?=\u0003?[\p{P}\p{S}])/gu, (_, c: string, marks: string) => entity(c) + marks)
    // (?<!…): the last sign of the text, not of another delimiter.
    .replace(/(?<![\u0001\u0002][*~]?)([\p{P}\p{S}])((?:\u0002(?:\*\*|\*|~~))+)([\p{L}\p{N}])/gu, (_, p: string, marks: string, c: string) => p + marks + entity(c))
    .replace(/!(?=\u0003)/g, "\\!") // "![..](..)" would be an image
    .replace(/[\u0001-\u0003]/g, "")
    .trimEnd();
}

/** What would start a heading, a list, a rule… at the start of a line, and indentation that would make code. */
const atLineStart = (line: string) =>
  line
    .replace(/^(\s*)([#+=-])/, "$1\\$2")
    .replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2")
    .replace(/^ /, "&#32;")
    .replace(/^\t/, "&#9;");

function paragraph(nodes: Raw[], members: Members): string {
  const lines = inlineLines(nodes, members).map(markdownLine);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.map(atLineStart).join("\\\n");
}

function heading(n: Raw, members: Members): string {
  const text = inlineLines(kids(n), members).map(markdownLine).filter(Boolean).join(" ");
  // A "#" at the end would be taken as the closing of the heading.
  return `${"#".repeat(headingLevel(n.attrs?.level))} ${text.replace(/(^|\s)(#+)$/, "$1\\$2")}`.trimEnd();
}

// --- Markdown: blocks

interface Block {
  text: string;
  /** Of a list: "-" or "*", "." or ")". */
  marker?: string;
  /** May follow a paragraph without a blank line. */
  tight?: boolean;
}

const prefixed = (text: string, first: string, rest: string) =>
  text
    .split("\n")
    .map((line, i) => (i === 0 ? first + line : line && rest + line).trimEnd())
    .join("\n");

function codeBlock(n: Raw, members: Members): string {
  const code = kids(n)
    .map((k) => (k.type === "hardBreak" ? "\n" : k.type === "mention" ? mentionText(k, members) : typeof k.text === "string" ? clean(k.text) : ""))
    .join("");
  const longest = (code.match(/`+/g) ?? []).reduce((n, r) => Math.max(n, r.length), 2); // Math.max(...) overflows the stack
  const fence = "`".repeat(longest + 1);
  return `${fence}${codeLanguage(n.attrs?.language) ?? ""}\n${code}\n${fence}`;
}

/** Two lists in a row with the same marker would be one: then the other marker. */
function list(n: Raw, previous: Block | undefined, members: Members, depth: number): Block {
  const ordered = n.type === "orderedList";
  const [one, other] = ordered ? [".", ")"] : ["-", "*"];
  const marker = previous?.marker === one ? other : one;
  const start = listStart(n.attrs?.start);
  let firstText = false;
  const items = kids(n).map((item, i) => {
    const isItem = item.type === "listItem" || item.type === "taskItem";
    const body = blocks(isItem ? kids(item) : [item], members, depth + 1);
    // An item whose own line is empty: what it holds starts on the next one.
    const bare = isItem && !paragraph(kids(item).slice(0, 1), members) && !paragraph(kids(asRaw(kids(item)[0])), members);
    const text = body.reduce((all, b, k) => (k === 0 ? b.text : `${all}${b.tight ? "\n" : "\n\n"}${b.text}`), "");
    if (i === 0) firstText = !bare && text !== "";
    const lead = ordered ? `${start + i}${marker} ` : `${marker} `;
    const box = n.type === "taskList" ? (item.attrs?.checked === true ? "[x] " : "[ ] ") : "";
    return prefixed(bare && text ? `\n${text}` : text, lead + box, " ".repeat(lead.length));
  });
  // Only "1." or a bullet with text can interrupt a paragraph.
  return { text: items.join("\n"), marker, tight: firstText && (!ordered || start === 1) };
}

function blocks(nodes: Raw[], members: Members, depth: number): Block[] {
  const out: Block[] = [];
  if (tooDeep(depth)) return out;
  const add = (b: Block) => void (b.text && out.push(b));
  let inline: Raw[] = [];
  const flush = () => {
    add({ text: paragraph(inline, members) });
    inline = [];
  };
  for (const n of nodes) {
    if (isInline(n)) {
      inline.push(n);
      continue;
    }
    flush();
    if (n.type === "paragraph") add({ text: paragraph(kids(n), members) });
    else if (n.type === "heading") add({ text: heading(n, members) });
    else if (n.type === "bulletList" || n.type === "orderedList" || n.type === "taskList") add(list(n, out[out.length - 1], members, depth));
    else if (n.type === "blockquote") {
      const quoted = blocks(kids(n), members, depth + 1).map((b) => b.text);
      if (quoted.length) add({ text: prefixed(quoted.join("\n\n"), "> ", "> ").replace(/^$/gm, ">") });
    } else if (n.type === "codeBlock") add({ text: codeBlock(n, members) });
    else if (n.type === "horizontalRule") add({ text: "___" }); // "---" and "***" can be read as something else
    else for (const b of blocks(kids(n), members, depth + 1)) add(b); // unknown: what it holds
  }
  flush();
  return out;
}

const topBlocks = (content: Json | null) => {
  const root = asRaw(content);
  return root.type === "doc" ? kids(root) : [];
};

export function toMarkdown(title: string, content: Json | null, members: Members): string {
  const h1 = `# ${escapeText(oneLine(title)).replace(/(^|\s)(#+)$/, "$1\\$2")}`;
  return `${[h1, ...blocks(topBlocks(content), members, 1).map((b) => b.text)].join("\n\n")}\n`;
}

// --- plain text

/** After the last letter of each link comes its address, unless the text is the address. */
function withAddresses(n: Raw, depth: number): Raw {
  if (tooDeep(depth) || !Array.isArray(n.content)) return { ...n, content: [] };
  const out: Raw[] = [];
  let href: string | null = null;
  let label = "";
  const close = () => {
    if (href !== null && label !== href && `mailto:${label}` !== href) out.push({ type: "text", text: ` (${href})` });
    href = null;
    label = "";
  };
  for (const k of kids(n)) {
    const to = isInline(k) ? hrefOf(k) : null;
    if (to !== href) close();
    href = to;
    if (to !== null && typeof k.text === "string") label += k.text;
    out.push(isInline(k) ? k : withAddresses(k, depth + 1));
  }
  close();
  return { ...n, content: out };
}

export function toPlainText(title: string, content: Json | null, members: Members): string {
  const root = withAddresses({ content: topBlocks(content) }, 1);
  const body = clean(pageText(root as unknown as Json, members));
  return `${oneLine(title)}\n${body ? `\n${body}\n` : ""}`;
}

// --- the file

const MAX_NAME_BYTES = 150;

/** The title as a file name that every system takes. */
export function fileStem(title: string): string {
  let name = title
    .normalize("NFC")
    .replace(/[؜​‌‎‏‪-‮⁦-⁩﻿\p{Cs}]/gu, "") // invisible, or turns the name around
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, " ")
    .replace(/(^|\s)\.+(?=\s|$)/g, " ") // ".." of a path
    .replace(/\s+/g, " ")
    .replace(/^[. ]+/, "");
  let bytes = 0;
  let cut = "";
  for (const c of name) {
    bytes += new TextEncoder().encode(c).length;
    if (bytes > MAX_NAME_BYTES) break;
    cut += c;
  }
  name = cut.replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  return name || "Tanpa judul";
}

export const fileName = (title: string, extension: "md" | "txt") => `${fileStem(title)}.${extension}`;

/** Saves `text` as a UTF-8 file. */
export function downloadFile(name: string, text: string, type: "text/markdown" | "text/plain"): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // at once would cancel the download in some browsers
}
