import { Fragment, useMemo } from "react";
import { parseMarkdown, type Block, type Inline } from "@/lib/markdown";
import { CodeBlock } from "./CodeBlock";

const LANGUAGE: Record<string, string> = { go: "Go", js: "Node", python: "Python" };

function Inlines({ parts }: { parts: Inline[] }) {
  return parts.map((p, i) => {
    if (p.type === "code")
      return (
        <code key={i} className="rounded bg-surface-muted px-1 font-mono text-[0.92em] break-words">
          {p.text}
        </code>
      );
    if (p.type === "bold")
      return (
        <strong key={i} className="font-semibold">
          <Inlines parts={p.children} />
        </strong>
      );
    return <Fragment key={i}>{p.text}</Fragment>;
  });
}

/** The heading that names the code block or table below it for a screen reader. */
const headingAbove = (blocks: Block[], at: number) => blocks.slice(0, at).findLast((b) => b.type === "heading")?.text ?? "";

/** A description of the OpenAPI document (lib/markdown: a small subset, rendered as text only). */
export function Markdown({ source, level = 3 }: { source: string; level?: 2 | 3 | 4 }) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  const Heading = `h${level}` as const;
  // Several code blocks under one heading are numbered: region names must differ.
  const codeLabel = (b: Block & { type: "code" }, i: number) => {
    const name = (at: number, lang: string) => headingAbove(blocks, at) || `Contoh kode ${LANGUAGE[lang] ?? lang}`.trim();
    const label = name(i, b.lang);
    const same = blocks.map((o, j) => ({ o, j })).filter(({ o, j }) => o.type === "code" && name(j, o.lang) === label);
    return same.length > 1 ? `${label}, contoh ${same.findIndex((x) => x.j === i) + 1}` : label;
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {blocks.map((b, i) => {
        switch (b.type) {
          case "heading":
            return (
              <Heading key={i} className="mt-2 text-base font-semibold">
                {b.text}
              </Heading>
            );
          case "paragraph":
            return (
              <p key={i} className="max-w-3xl">
                <Inlines parts={b.children} />
              </p>
            );
          case "code":
            return <CodeBlock key={i} code={b.text} label={codeLabel(b, i)} />;
          case "table":
            return (
              <div key={i} tabIndex={0} role="region" aria-label={`Tabel ${headingAbove(blocks, i)}`.trim()} className="overflow-x-auto rounded-control border border-border">
                <table className="w-full min-w-[28rem] border-collapse text-left text-sm">
                  <thead className="bg-surface-muted">
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j} scope="col" className="px-3 py-2 font-semibold">
                          <Inlines parts={c} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, j) => (
                      <tr key={j} className="border-t border-border align-top">
                        {row.map((c, k) => (
                          <td key={k} className="px-3 py-2">
                            <Inlines parts={c} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}
