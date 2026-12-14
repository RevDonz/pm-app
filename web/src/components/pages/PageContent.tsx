"use client";

import { getSchema } from "@tiptap/core";
import { DOMSerializer, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { useLayoutEffect, useRef } from "react";
import type { Json, Member } from "@/lib/types";
import { MAX_PAGE_DEPTH, pageExtensions } from "./pageSchema";

/**
 * Read-only page content: the same schema and markup as the editor, without an editor. Never put it (or this
 * JSON) into the Yjs document. `members` gives the mentions their names.
 */
export function PageContent({ content, members }: { content: Json | null; members: Map<string, Member> }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    box.current!.replaceChildren(...renderPageContent(content, members));
  }, [content, members]);
  // React renders no children here, so it never touches what the effect puts in.
  return <div ref={box} className="text-base break-words whitespace-pre-wrap text-text" />;
}

/** The markup of a document, as PageContent shows it. */
export function renderPageContent(content: Json | null, members: Map<string, Member>) {
  const schema = getSchema(pageExtensions({ members: () => members }));
  const serializer = DOMSerializer.fromSchema(schema);
  return pageBlocks(content, schema).map((n) => serializer.serializeNode(n));
}

/** The blocks of a document. One that does not fit the schema becomes paragraphs with its text (P11). */
function pageBlocks(content: Json | null, schema: Schema): PMNode[] {
  const root = asNode(content);
  if (!root) return [];
  const parts = root.type === "doc" ? kids(root) : [root];
  return parts.flatMap((part) => fitting(part, schema) ?? plainBlocks(part, schema));
}

function fitting(part: unknown, schema: Schema): PMNode[] | null {
  try {
    const node = schema.nodeFromJSON(part);
    node.check();
    return schema.topNodeType.contentMatch.matchType(node.type) ? [node] : null;
  } catch {
    return null;
  }
}

interface Raw {
  type?: unknown;
  text?: unknown;
  attrs?: { id?: unknown } | null;
  content?: unknown;
}
const asNode = (v: unknown): Raw | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : null);
const kids = (n: Raw): unknown[] => (Array.isArray(n.content) ? n.content : []);

function plainBlocks(part: unknown, schema: Schema): PMNode[] {
  const out: PMNode[] = [];
  let line: PMNode[] = [];
  const flush = () => {
    if (line.some((n) => !n.isText || n.text!.trim())) out.push(schema.node("paragraph", null, line));
    line = [];
  };
  const walk = (v: unknown, depth: number) => {
    const n = asNode(v);
    if (!n || depth > MAX_PAGE_DEPTH) return;
    if (n.type === "text") {
      if (typeof n.text === "string" && n.text) line.push(schema.text(n.text));
    } else if (n.type === "hardBreak") {
      line.push(schema.node("hardBreak"));
    } else if (n.type === "mention") {
      line.push(schema.node("mention", { id: n.attrs?.id }));
    } else {
      flush();
      for (const k of kids(n)) walk(k, depth + 1);
      flush();
    }
  };
  walk(part, 2);
  flush();
  return out;
}
