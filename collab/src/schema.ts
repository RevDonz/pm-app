/**
 * The page schema: what Go keeps (api/internal/richtext/pagedoc.go) and the
 * editor accepts (web/src/components/pages/pageSchema.ts on TipTap's content
 * expressions). test/schema.test.ts compares the names with both files.
 */

/**
 * - blocks: `block+` (doc, blockquote) or `paragraph block*` (items);
 * - list: only its own items, at least one;
 * - text: `inline*`, or `text*` without marks (codeBlock);
 * - leaf: no children.
 */
export type NodeRule =
  | { kind: "blocks"; firstParagraph: boolean; attrs: Attrs }
  | { kind: "list"; item: string; attrs: Attrs }
  | { kind: "text"; code: boolean; attrs: Attrs }
  | { kind: "leaf"; inline: boolean; attrs: Attrs };
type Attrs = Readonly<Record<string, "number" | "boolean" | "string">>;

const NODES: Readonly<Record<string, NodeRule>> = Object.freeze({
  doc: { kind: "blocks", firstParagraph: false, attrs: {} },
  paragraph: { kind: "text", code: false, attrs: {} },
  heading: { kind: "text", code: false, attrs: { level: "number" } },
  codeBlock: { kind: "text", code: true, attrs: { language: "string" } },
  blockquote: { kind: "blocks", firstParagraph: false, attrs: {} },
  bulletList: { kind: "list", item: "listItem", attrs: {} },
  orderedList: { kind: "list", item: "listItem", attrs: { start: "number" } },
  listItem: { kind: "blocks", firstParagraph: true, attrs: {} },
  taskList: { kind: "list", item: "taskItem", attrs: {} },
  taskItem: { kind: "blocks", firstParagraph: true, attrs: { checked: "boolean" } },
  horizontalRule: { kind: "leaf", inline: false, attrs: {} },
  hardBreak: { kind: "leaf", inline: true, attrs: {} },
  mention: { kind: "leaf", inline: true, attrs: { id: "string" } },
});
/** Nodes that only their list may hold. */
const ITEMS = new Set(["listItem", "taskItem"]);

/** `text` is not here: in Yjs it is an XmlText, never an element. */
export const NODE_NAMES: readonly string[] = Object.keys(NODES);
/** Marks; `link` carries `{href}`, the others nothing. */
export const MARK_NAMES: readonly string[] = ["bold", "italic", "strike", "code", "link"];
const MARKS = new Set(MARK_NAMES);

/** Go's MaxPageDocDepth: the longest node path, the doc and the text included. */
export const MAX_DEPTH = 64;

/** The rule of an element by name; null for an unknown one (and for an element that calls itself "doc"). */
export function ruleOf(name: string): NodeRule | null {
  return name !== "doc" && Object.hasOwn(NODES, name) ? NODES[name]! : null;
}

/**
 * An element by the name of something that is no element in Yjs. ProseMirror
 * knows these types, so y-tiptap builds them and the editor breaks: unlike an
 * unknown name they are never a newer version's.
 */
export function isReserved(name: string): boolean {
  return name === "doc" || name === "text";
}

/** The name of a Y.XmlText here (no element can have it: `text` is a node name in ProseMirror). */
export const TEXT = "#text";

/**
 * May `child` ever stand in `parent` ("doc" or a node's name)? Only the kind of
 * the child counts; that something must be there or come first is another matter.
 */
export function mayHold(parent: string, child: string): boolean {
  const rule = Object.hasOwn(NODES, parent) ? NODES[parent]! : null;
  const own = ruleOf(child);
  if (!rule || rule.kind === "leaf" || (child !== TEXT && !own)) return false;
  if (rule.kind === "list") return child === rule.item;
  const inline = own === null || (own.kind === "leaf" && own.inline);
  if (rule.kind === "text") return inline && !(rule.code && own);
  return !inline && !ITEMS.has(child);
}

/** Levels below a node that it needs so that somebody can type in it: a list holds an item, a paragraph and its text. */
const BELOW = { list: 3, blocks: 2, text: 1, leaf: 0 } as const;
/** Is there room for this node at `level` (the doc is 1)? */
export function hasRoom(name: string, level: number): boolean {
  const rule = ruleOf(name);
  return level + (rule ? BELOW[rule.kind] : 0) <= MAX_DEPTH;
}

export function isMark(name: string): boolean {
  return MARKS.has(name);
}

/** What an attribute may hold: anything else (an object, a Yjs type, a BigInt, NaN) breaks comparing, drawing or saving it. */
export function isPlain(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

/** A mark's value is true or an object of plain values; a link has a string href. */
export function markValueFits(name: string, value: unknown): boolean {
  if (name === "link" && typeof (value as { href?: unknown } | null)?.href !== "string") return false;
  if (typeof value !== "object" || value === null) return value === true;
  return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(isPlain);
}
