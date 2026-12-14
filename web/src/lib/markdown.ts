// The small Markdown subset of the OpenAPI descriptions (/docs/api): paragraphs, a line that is only bold (a
// heading), pipe tables, fenced code blocks, `code` and **bold**. Anything else stays plain text. The result is
// data that React renders as text, so no HTML of the document ever reaches the page.

export type Inline = { type: "text"; text: string } | { type: "code"; text: string } | { type: "bold"; children: Inline[] };

export type Block =
  | { type: "heading"; text: string }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; text: string }
  | { type: "table"; head: Inline[][]; rows: Inline[][][] };

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  // Leftmost wins: a ** inside `code` stays code, and code inside bold is parsed within it.
  for (const m of src.matchAll(/`([^`]+)`|\*\*(.+?)\*\*/g)) {
    if (m.index > last) out.push({ type: "text", text: src.slice(last, m.index) });
    out.push(m[1] !== undefined ? { type: "code", text: m[1] } : { type: "bold", children: parseInline(m[2]) });
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push({ type: "text", text: src.slice(last) });
  return out;
}

/** The cells of "| a | b |"; a | inside `code` or written \| does not split. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return (inner.match(/(?:`[^`]*`|\\\||[^|])+|(?<=\||^)(?=\||$)/g) ?? []).map((c) => c.trim().replace(/\\\|/g, "|"));
}

const isRow = (line: string) => line.trimStart().startsWith("|");
const isDivider = (line: string) => isRow(line) && /^[\s|:-]+$/.test(line);
const fence = (line: string) => /^```\s*([\w-]*)\s*$/.exec(line);

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length === 0) return;
    const joined = text.join(" ");
    const heading = /^\*\*([^*]+)\*\*$/.exec(joined);
    out.push(heading ? { type: "heading", text: heading[1] } : { type: "paragraph", children: parseInline(joined) });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const open = fence(line);
    if (open) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++) body.push(lines[i]);
      out.push({ type: "code", lang: open[1], text: body.join("\n") });
    } else if (isRow(line) && i + 1 < lines.length && isDivider(lines[i + 1])) {
      flush();
      const head = cells(line).map(parseInline);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && isRow(lines[i]); i++) rows.push(cells(lines[i]).map(parseInline));
      i--;
      out.push({ type: "table", head, rows });
    } else if (line.trim() === "") {
      flush();
    } else {
      text.push(line.trim());
    }
  }
  flush();
  return out;
}
