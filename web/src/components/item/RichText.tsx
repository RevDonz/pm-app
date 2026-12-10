import type { ReactNode } from "react";
import type { Json } from "@/lib/types";

interface Mark {
  type?: string;
  attrs?: { href?: string };
}
interface DocNode {
  type?: string;
  text?: string;
  attrs?: { id?: string; label?: string; level?: number };
  marks?: Mark[];
  content?: DocNode[];
}

const SAFE_HREF = /^(https?:|mailto:)/i;

function marked(text: string, marks: Mark[] | undefined): ReactNode {
  let out: ReactNode = text;
  for (const m of marks ?? []) {
    switch (m.type) {
      case "bold":
        out = <strong>{out}</strong>;
        break;
      case "italic":
        out = <em>{out}</em>;
        break;
      case "strike":
        out = <s>{out}</s>;
        break;
      case "code":
        out = <code className="rounded bg-bg px-1">{out}</code>;
        break;
      case "link": {
        const href = m.attrs?.href ?? "";
        if (SAFE_HREF.test(href)) {
          out = (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-accent-text underline">
              {out}
            </a>
          );
        }
        break;
      }
    }
  }
  return out;
}

function kids(n: DocNode): ReactNode[] {
  return (n.content ?? []).map((c, i) => <Node key={i} n={c} />);
}

function Node({ n }: { n: DocNode }): ReactNode {
  switch (n.type) {
    case "text":
      return marked(n.text ?? "", n.marks);
    case "mention":
      return <span className="rounded-chip bg-accent/15 px-1 font-semibold text-accent-text">@{n.attrs?.label ?? n.attrs?.id}</span>;
    case "hardBreak":
      return <br />;
    case "paragraph":
      return <p className="my-1">{kids(n)}</p>;
    case "heading":
      return <p className="my-1 font-bold">{kids(n)}</p>;
    case "bulletList":
      return <ul className="my-1 list-disc pl-5">{kids(n)}</ul>;
    case "orderedList":
      return <ol className="my-1 list-decimal pl-5">{kids(n)}</ol>;
    case "listItem":
      return <li>{kids(n)}</li>;
    case "blockquote":
      return <blockquote className="my-1 border-l-4 border-border pl-3">{kids(n)}</blockquote>;
    case "codeBlock":
      return <pre className="my-1 overflow-x-auto rounded-control bg-bg p-2">{kids(n)}</pre>;
    case "horizontalRule":
      return <hr className="my-2 border-border" />;
    default:
      return <>{kids(n)}</>; // unknown node: its content still shows
  }
}

/**
 * Read-only render of a stored TipTap document as React elements: text is
 * always escaped, and links must be http(s) or mailto. No raw HTML anywhere.
 */
export function RichText({ doc }: { doc: Json }) {
  if (!doc || typeof doc !== "object") return null;
  return <div className="break-words text-sm text-text">{kids(doc as DocNode)}</div>;
}
