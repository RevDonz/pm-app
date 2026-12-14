// The one schema of a page (spec §5.6.8, G74, P11), for the editor, read mode and the revision preview.
//
// This is the gate against script injection: a colleague's raw Yjs update reaches this browser without passing
// the Go normaliser, and the stored Yjs state is replayed on load. So every document value is hostile here:
// ProseMirror does not check attribute *values* when it builds nodes from Yjs, and TipTap's own extensions put
// them in the DOM. Rules of this file:
//   - SHAPES is an allow-list: a node or mark that is not in it does not exist, nor does an attribute.
//   - `html` gets the node and returns fixed markup; a document value goes in only through one of the
//     functions below it (headingLevel, listStart, codeLanguage, mentionId, isAllowedPageHref).
//   - never use TipTap's HTMLAttributes argument, and never put an unchecked value where an array could
//     become markup (the third element of a DOM spec).
// Shapes that would crash y-tiptap or the tab are removed before it sees them: pageGuard.ts.
// The node, mark and value rules are those of api/internal/richtext/pagedoc.go; pageSchema.test.tsx compares them.

import type { HocuspocusProvider } from "@hocuspocus/provider";
import { Extension, getSchema, type AnyExtension, type Attributes, type Editor } from "@tiptap/core";
import Collaboration, { isChangeOrigin } from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import Link from "@tiptap/extension-link";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Mention from "@tiptap/extension-mention";
import { Placeholder } from "@tiptap/extensions";
import { Fragment, Slice, type DOMOutputSpec, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, type Transaction } from "@tiptap/pm/state";
import { DecorationSet, type EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import type { SuggestionOptions } from "@tiptap/suggestion";
import { yCursorPlugin, yCursorPluginKey, ySyncPluginKey } from "@tiptap/y-tiptap";
import type * as Y from "yjs";
import { openLinks } from "@/components/ui/openLinks";
import type { Member } from "@/lib/types";
import { fillEmptyBlocks, fitsSchema, guardPage, MAX_PAGE_DEPTH, PAGE_FIELD, prunePage } from "./pageGuard";

export { MAX_PAGE_DEPTH } from "./pageGuard";

export const UNKNOWN_MEMBER = "Anggota tidak dikenal";

// --- values

const MAX_HREF = 2048;
/** White space, C0/C1 controls, DEL, backslash and the characters that end an attribute. */
const HREF_FORBIDDEN = /[\u0000- \u007f-\u009f\\"'<>`]|\p{Surrogate}/u;
const BAD_ESCAPE = /%(?![0-9a-f]{2})/i;
/** scheme://authority, then path, query and fragment. */
const WEB_HREF = /^https?:\/\/([^/?#]+)([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/i;
const MAIL_HREF = /^mailto:[^/?#][^?#]*(?:\?[^#]*)?(?:#(.*))?$/i;

/**
 * May `href` be a link in a page? http(s) with a host, or mailto with an address, at most 2,048 characters.
 * No user info: in https://bank.example@other.example the link goes to other.example. The same answers as
 * SafePageHref in api/internal/richtext/pagedoc.go, or stricter.
 */
export function isAllowedPageHref(href: string): boolean {
  if (typeof href !== "string" || href.length > 2 * MAX_HREF || HREF_FORBIDDEN.test(href) || [...href].length > MAX_HREF) return false;
  const web = WEB_HREF.exec(href);
  if (!web) {
    const mail = MAIL_HREF.exec(href);
    return mail !== null && !BAD_ESCAPE.test(mail[1] ?? "");
  }
  const [, authority, path, fragment = ""] = web;
  if (/[%{}@]/.test(authority) || BAD_ESCAPE.test(path) || BAD_ESCAPE.test(fragment)) return false;
  try {
    return new URL(href).hostname !== ""; // host and port
  } catch {
    return false;
  }
}

/** 1–3: a number is clamped, anything else is 1. */
export function headingLevel(v: unknown): 1 | 2 | 3 {
  if (typeof v !== "number" || !(v >= 2)) return 1;
  return v >= 3 ? 3 : 2;
}

/** A whole number from 1 to 100,000, else 1. */
export function listStart(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100_000 ? v : 1;
}

export function codeLanguage(v: unknown): string | null {
  return typeof v === "string" && /^[a-z0-9+#-]{1,20}$/.test(v) ? v : null;
}

/** A member id in its canonical form, else null. */
export function mentionId(v: unknown): string | null {
  return typeof v === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : null;
}

/** A colour that may go into a style attribute: #rrggbb, else a neutral one. */
function safeColor(v: unknown): string {
  return typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : "#334155";
}

// --- the allow-list

/** What one node or mark may hold and how it looks. `html` is absent where ProseMirror draws it (doc, text). */
interface Shape {
  attributes?: Attributes;
  html?: (n: PMNode | Mark) => DOMOutputSpec;
  /** Other fields of the extension to replace. */
  more?: object;
}

/** There is no table node: each cell of a pasted table is a paragraph, unless it already holds blocks. */
const CELL_BLOCKS = "p, div, ul, ol, pre, blockquote, table, h1, h2, h3, h4, h5, h6";
const PARAGRAPH_TAGS = [{ tag: "p" }, { tag: "td, th", getAttrs: (e: HTMLElement) => (e.querySelector(CELL_BLOCKS) ? false : null) }];

const taskLabel = (n: PMNode) => (n.textContent.trim() ? `Tugas: ${n.textContent.trim().slice(0, 100)}` : "Tugas kosong");
/** The checkbox stands in the padding, so `page-indent` can take that indentation back. */
const TASK_ITEM = { "data-type": "taskItem", class: "relative pl-6 [&>label]:absolute [&>label]:top-1 [&>label]:left-0" };
// `page-indent` with --page-indent, the indentation of the block: globals.css takes it back from the eighth
// level on. Without a limit the text of a deeply nested block gets one character per line.

function shapes(nameOf: (id: string | null) => string): Record<string, Shape> {
  return {
    doc: {},
    text: {},
    paragraph: { html: () => ["p", { class: "my-1" }, 0], more: { parseHTML: () => PARAGRAPH_TAGS } },
    heading: {
      attributes: { level: { default: 1, rendered: false, parseHTML: (e) => headingLevel(Number(e.tagName.slice(1))) } },
      html: (n) => {
        const level = headingLevel(n.attrs.level);
        return [`h${level}`, { class: ["mt-4 mb-1 text-xl font-bold", "mt-3 mb-1 text-lg font-bold", "mt-2 mb-1 text-base font-bold"][level - 1] }, 0];
      },
    },
    bulletList: { html: () => ["ul", { class: "page-indent my-1 list-disc pl-5 [--page-indent:1.25rem]" }, 0] },
    orderedList: {
      attributes: { start: { default: 1, rendered: false, parseHTML: (e) => listStart(Number(e.getAttribute("start") ?? 1)) } },
      html: (n) => {
        const start = listStart(n.attrs.start);
        return ["ol", { class: "page-indent my-1 list-decimal pl-5 [--page-indent:1.25rem]", ...(start === 1 ? {} : { start }) }, 0];
      },
    },
    listItem: { html: () => ["li", 0] },
    taskList: { html: () => ["ul", { class: "page-indent my-1 [--page-indent:1.5rem]", "data-type": "taskList" }, 0] },
    taskItem: {
      attributes: {
        checked: {
          default: false,
          keepOnSplit: false,
          parseHTML: (e) => e.getAttribute("data-checked") === "true",
          renderHTML: (a) => ({ "data-checked": String(a.checked === true) }), // read by the editor's node view
        },
      },
      html: (n) => {
        const checked = n.attrs.checked === true;
        return [
          "li",
          { ...TASK_ITEM, "data-checked": String(checked) },
          ["label", { contenteditable: "false" }, ["input", { type: "checkbox", disabled: "", ...(checked ? { checked: "" } : {}), "aria-label": taskLabel(n as PMNode) }]],
          ["div", 0],
        ];
      },
    },
    blockquote: { html: () => ["blockquote", { class: "page-indent my-1 border-l-4 border-border pl-3 [--page-indent:1rem]" }, 0] },
    codeBlock: {
      attributes: {
        language: {
          default: null,
          rendered: false,
          parseHTML: (e) => codeLanguage([...(e.firstElementChild ?? e).classList].find((c) => c.startsWith("language-"))?.slice("language-".length)),
        },
      },
      html: (n) => {
        const language = codeLanguage(n.attrs.language);
        return ["pre", { class: "my-1 overflow-x-auto rounded-control bg-bg p-2" }, ["code", language ? { class: `language-${language}` } : {}, 0]];
      },
    },
    horizontalRule: { html: () => ["hr", { class: "my-2 border-border" }] },
    hardBreak: { html: () => ["br"] },
    mention: {
      attributes: { id: { default: null, rendered: false, parseHTML: (e) => mentionId(e.getAttribute("data-id")) } },
      html: (n) => {
        const id = mentionId(n.attrs.id);
        return ["span", { class: "rounded-chip bg-accent/15 px-1 font-semibold text-accent-text", "data-type": "mention", ...(id ? { "data-id": id } : {}) }, `@${nameOf(id)}`];
      },
    },
    bold: { html: () => ["strong", 0] },
    italic: { html: () => ["em", 0] },
    strike: { html: () => ["s", 0] },
    // TipTap's code mark excludes the others, but two people formatting the same text at once can still combine
    // them in Yjs, and Go keeps that: such a page must fit the schema.
    code: { html: () => ["code", { class: "rounded bg-bg px-1" }, 0], more: { excludes: "code" } },
    link: {
      attributes: { href: { default: null, rendered: false, parseHTML: (e) => e.getAttribute("href") } },
      html: (m) =>
        isAllowedPageHref(m.attrs.href)
          ? ["a", { href: m.attrs.href as string, target: "_blank", rel: "noopener noreferrer nofollow", class: "text-accent-text underline" }, 0]
          : ["span", 0],
    },
  };
}

/** The extension with only its SHAPES entry as attributes and markup; a node or mark without one is left out. */
function strict(ext: AnyExtension, allowed: Record<string, Shape>): AnyExtension[] {
  if (ext.type === "extension") return [ext];
  if (!Object.hasOwn(allowed, ext.name)) return [];
  const { attributes = {}, html, more } = allowed[ext.name];
  return [
    (ext as typeof Mention).extend({
      addAttributes: () => attributes,
      ...(html ? { renderHTML: (p: { node?: PMNode; mark?: Mark }) => html((p.node ?? p.mark)!) } : {}),
      ...more,
    }) as AnyExtension,
  ];
}

// --- pasted content

/** The value an attribute of a page may have, by node and attribute name. */
const ATTR_VALUES: Record<string, Record<string, (v: unknown) => unknown>> = {
  heading: { level: headingLevel },
  orderedList: { start: listStart },
  codeBlock: { language: codeLanguage },
  taskItem: { checked: (v) => v === true },
  mention: { id: mentionId },
};

/**
 * parseHTML checks what comes from elements, but data-pm-slice (on a copied piece) names the nodes around it with
 * their attributes as JSON, which ProseMirror takes as they are and Yjs would hand to every colleague.
 */
function cleanPasted(fragment: Fragment): Fragment {
  const out: PMNode[] = [];
  fragment.forEach((node) => {
    const marks = node.marks.filter((m) => m.type.name !== "link" || isAllowedPageHref(m.attrs.href));
    if (node.isText) return void out.push(node.mark(marks));
    const attrs = { ...node.attrs };
    for (const [name, value] of Object.entries(ATTR_VALUES[node.type.name] ?? {})) attrs[name] = value(attrs[name]);
    if (node.type.name === "mention" && attrs.id === null) return; // nobody: the api would drop it too
    out.push(node.type.create(attrs, cleanPasted(node.content), marks));
  });
  return Fragment.fromArray(out);
}

const PasteClean = Extension.create({
  name: "pasteClean",
  addProseMirrorPlugins: () => [new Plugin({ props: { transformPasted: (slice) => new Slice(cleanPasted(slice.content), slice.openStart, slice.openEnd) } })],
});

// --- the extensions

export interface PageExtensionOptions {
  /** The project's members now; names are never taken from the document or from awareness. */
  members: () => Map<string, Member>;
  placeholder?: string;
  /** The "@" list: which members, and how it shows. What is inserted is always only the member's id. */
  mentions?: Pick<SuggestionOptions<{ id: string }>, "items" | "render">;
  collaboration?: {
    document: Y.Doc;
    provider: HocuspocusProvider;
    user: { id: string; name: string; color: string };
    /**
     * The page has content that this schema does not know or allow: an old tab during a deploy, or simultaneous
     * edits that collab has not repaired yet. The editor has locked itself and no longer shows all of the page.
     * Take it away (not in this call, it comes from inside Yjs), show the read-only copy, and make a new editor
     * once pageFits() says yes.
     */
    onMisfit: (error: Error) => void;
  };
}

/**
 * The extensions of a page. With `collaboration` the text lives in the Yjs document: give the editor no
 * `content`, it would be written into the document of everyone.
 */
export function pageExtensions({ members, placeholder, mentions, collaboration }: PageExtensionOptions): AnyExtension[] {
  const memberOf = (id: unknown) => members().get(mentionId(id) ?? "");
  const nameOf = (id: unknown) => memberName(memberOf(id));
  const allowed = shapes(nameOf);

  const kit = StarterKit.extend({
    addExtensions() {
      return (this.parent?.() ?? []).flatMap((e) => strict(e, allowed));
    },
  }).configure({
    underline: false,
    link: false,
    heading: { levels: [1, 2, 3] },
    undoRedo: false, // Collaboration has its own, which undoes only this person's changes
    trailingNode: false, // it would write a paragraph into the page of whoever opens it
  });

  return [
    kit,
    ...strict(PageLink, allowed),
    ...strict(
      Mention.configure({
        renderText: ({ node }) => `@${nameOf(node.attrs.id)}`,
        deleteTriggerWithBackspace: true,
        ...(mentions && {
          suggestion: {
            ...mentions,
            command: ({ editor, range, props }) =>
              void editor
                .chain()
                .focus()
                .insertContentAt(range, [{ type: "mention", attrs: { id: mentionId(props.id) } }, { type: "text", text: " " }])
                .run(),
          },
        }),
      }).extend({
        parseHTML: () => [{ tag: 'span[data-type="mention"]', getAttrs: (e) => (mentionId(e.getAttribute("data-id")) ? null : false) }],
      }),
      allowed,
    ),
    ...strict(TaskList, allowed),
    ...strict(PageTaskItem, allowed),
    PasteClean,
    ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
    ...(collaboration
      ? [
          PageGuard.configure(collaboration),
          DepthLimit,
          Collaboration.configure({ document: collaboration.document, field: PAGE_FIELD, provider: collaboration.provider }),
          pageCaret(memberOf).configure({ provider: collaboration.provider, user: collaboration.user }),
        ]
      : []),
  ];
}

type GuardOptions = Pick<NonNullable<PageExtensionOptions["collaboration"]>, "document" | "provider" | "onMisfit">;

const PageGuard = Extension.create<GuardOptions>({
  name: "pageGuard",
  priority: 2000, // before Collaboration (1000): its view binds the editor to the document
  onBeforeCreate() {
    // y-tiptap's default deletes what does not fit from the shared document, text included. Here and not in the
    // editor's options, so that no editor can forget it.
    this.editor.options.enableContentCheck = true;
    this.editor.options.onContentError = ({ editor, error }) => {
      // The same event reports a bad insertContent() call, which is no misfit of the page.
      const locked = ySyncPluginKey.getState(editor.state)?.binding?.invalidContentError || editor.storage.collaboration.isDisabled;
      if (!locked) return;
      if (this.options.document.getXmlFragment(PAGE_FIELD).length > 0) return this.options.onMisfit(error);
      editor.storage.collaboration.isDisabled = false;
      queueMicrotask(() => !editor.isDestroyed && goOnEmpty(editor)); // not inside the Yjs transaction
    };
  },
  addProseMirrorPlugins() {
    const { document, provider } = this.options;
    return [
      new Plugin({
        view: (view) => {
          prunePage(document, provider);
          const unguard = guardPage(document, provider);
          const unfill = fillOwnBlocks(document, view);
          return {
            destroy: () => {
              unfill();
              unguard();
            },
          };
        },
      }),
    ];
  },
});

/**
 * Adds fillEmptyBlocks to every change that y-tiptap writes into the document: in the same transaction, so it
 * leaves in the same message and undo takes it back with the rest. The binding has no hook for this.
 */
function fillOwnBlocks(document: Y.Doc, view: EditorView): () => void {
  const binding = ySyncPluginKey.getState(view.state)?.binding as unknown as { _prosemirrorChanged: (...args: unknown[]) => void } | undefined;
  if (!binding) return () => {};
  const write = binding._prosemirrorChanged;
  const isTextBlock = (name: string) => view.state.schema.nodes[name]?.isTextblock === true;
  binding._prosemirrorChanged = (...args) =>
    document.transact(() => {
      write.apply(binding, args);
      fillEmptyBlocks(document._transaction!, isTextBlock);
    }, ySyncPluginKey);
  return () => {
    binding._prosemirrorChanged = write;
  };
}

/**
 * A page without any block is no misfit: two people who delete each other's last paragraph make one, and so does
 * Ctrl+Z on a new page. collab puts a paragraph in, but maybe not now (offline). y-tiptap accepts an empty page
 * only until it has held something, so it is told that this one has not. A new editor would do as well, but it
 * would forget what Ctrl+Y can bring back.
 */
function goOnEmpty(editor: Editor): void {
  const binding = ySyncPluginKey.getState(editor.state)?.binding as unknown as { type: Y.XmlFragment; hasSharedContent: boolean; _forceRerender(): void } | undefined;
  if (!binding || binding.type.length > 0) return; // filled meanwhile
  binding.hasSharedContent = false;
  binding._forceRerender();
}

/**
 * After onMisfit: would a new editor show and edit the whole page now? Costs a walk of the page (~80 ms at 2 MB).
 * First it removes, with the provider as origin, what no editor can bind to: the editor that did so has gone.
 */
export function pageFits(document: Y.Doc, provider: unknown): boolean {
  prunePage(document, provider);
  return fitsSchema(document, getSchema(pageExtensions({ members: () => new Map() })));
}

/** The deepest level this person may make. A few levels are left, so that what a colleague adds inside still fits. */
export const LOCAL_PAGE_DEPTH = MAX_PAGE_DEPTH - 4;

/**
 * Refuses an own change that nests deeper than LOCAL_PAGE_DEPTH. Beyond MAX_PAGE_DEPTH other browsers and collab
 * cut the page, and with it what a colleague typed there. Where it is that deep already, everything that does
 * not go deeper still works.
 */
const DepthLimit = Extension.create({
  name: "depthLimit",
  addProseMirrorPlugins: () => [
    new Plugin({
      filterTransaction: (tr) => {
        if (!tr.docChanged || isChangeOrigin(tr)) return true;
        return tr.mapping.maps.every((map, n) => {
          // The whole span of the step: wrapping something in a quote only touches its two ends.
          let [from, to, start, end] = [Infinity, -1, Infinity, -1];
          map.forEach((oldFrom, oldTo, newFrom, newTo) => {
            [from, to, start, end] = [Math.min(from, oldFrom), Math.max(to, oldTo), Math.min(start, newFrom), Math.max(end, newTo)];
          });
          if (end < 0) return true;
          const depth = deepest(tr.docs[n + 1] ?? tr.doc, start, end);
          return depth <= LOCAL_PAGE_DEPTH || depth <= deepest(tr.docs[n], from, to);
        });
      },
    }),
  ],
});

/** The deepest level between two positions, counted as in pageGuard: the document is 1, text a level of its own. */
function deepest(doc: Transaction["doc"], from: number, to: number): number {
  let level = doc.resolve(from).depth + 1;
  doc.nodesBetween(from, to, (node, pos) => {
    level = Math.max(level, doc.resolve(pos).depth + (node.isTextblock ? 3 : 2));
  });
  return level;
}

const memberName = (m: Member | undefined) => String(m?.name ?? UNKNOWN_MEMBER);

/**
 * Brings the names in an open editor up to date with the member list: mentions and carets are drawn once, and
 * ProseMirror ignores a change inside them. Nothing reaches the document.
 */
export function redrawMembers(root: HTMLElement, members: ReadonlyMap<string, Member>): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-type="mention"]')) {
    const text = `@${memberName(members.get(el.dataset.id ?? ""))}`;
    if (el.textContent !== text) el.textContent = text;
  }
  for (const caret of root.querySelectorAll<HTMLElement>("[data-caret]")) paintCaret(caret, members.get(caret.dataset.caret!));
}

function paintCaret(caret: HTMLElement, m: Member | undefined): void {
  const color = safeColor(m?.avatar_color);
  const label = caret.firstElementChild as HTMLElement;
  caret.style.borderColor = color;
  label.style.backgroundColor = color;
  if (label.textContent !== memberName(m)) label.textContent = memberName(m);
}

const PageLink = Link.extend({
  addProseMirrorPlugins() {
    // A URL becomes a link for whoever types it. Without this every open editor would add it to a colleague's
    // text again, and opening a page would bring back links that someone took out.
    const plugins = (this.parent?.() ?? []).map((p) => {
      const append = p.spec.appendTransaction;
      if (!append) return p;
      return new Plugin({ ...p.spec, appendTransaction: (trs, before, after) => (trs.some((tr) => isChangeOrigin(tr)) ? null : append.call(p, trs, before, after)) });
    });
    // TipTap's own click handler calls window.open without noopener.
    plugins.push(openLinks(isAllowedPageHref));
    return plugins;
  },
}).configure({
  protocols: ["http", "https", "mailto"],
  defaultProtocol: "https",
  isAllowedUri: isAllowedPageHref,
  openOnClick: false,
  HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" },
});

const PageTaskItem = TaskItem.configure({ nested: true, HTMLAttributes: TASK_ITEM, a11y: { checkboxLabel: taskLabel } }).extend({
  addNodeView() {
    const make = this.parent?.();
    if (!make) return null;
    return (props) => {
      const view = make(props);
      // TipTap ticks the box for any truthy value.
      const sync = (n: PMNode) => {
        const input = (view.dom as HTMLElement).querySelector("input");
        if (input) input.checked = n.attrs.checked === true;
      };
      sync(props.node);
      return {
        ...view,
        update: (node, ...rest) => {
          const kept = view.update?.(node, ...rest) ?? false;
          if (kept) sync(node);
          return kept;
        },
      };
    };
  },
});

// --- carets of other people (G81)

const isYId = (v: unknown) => {
  const id = v as { client?: unknown; clock?: unknown } | null;
  return typeof id === "object" && id !== null && Number.isSafeInteger(id.client) && Number.isSafeInteger(id.clock) && (id.client as number) >= 0 && (id.clock as number) >= 0;
};

/** A position as Yjs writes it. Any other root name would create that type in the document. */
function isCursorPosition(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const { type = null, item = null, tname = null } = v as Record<string, unknown>;
  return (type === null || isYId(type)) && (item === null || isYId(item)) && (tname === null || tname === "default") && (type !== null || item !== null || tname !== null);
}

function pageCaret(memberOf: (id: unknown) => Member | undefined) {
  return CollaborationCaret.extend({
    addProseMirrorPlugins() {
      const carets = yCursorPlugin(this.options.provider.awareness, {
        awarenessStateFilter: (mine, theirs, state) => {
          const { cursor, user } = (state ?? {}) as { cursor?: { anchor?: unknown; head?: unknown } | null; user?: { name?: unknown; color?: unknown } | null };
          // y-tiptap reads both as text, though nothing here shows them.
          if (![user?.name ?? "", user?.color ?? ""].every((v) => typeof v === "string")) return false;
          return mine !== theirs && typeof cursor === "object" && cursor !== null && isCursorPosition(cursor.anchor) && isCursorPosition(cursor.head);
        },
        // Of the awareness user only the id counts: collab checks it against the connection, name and colour not.
        cursorBuilder: (user) => {
          const id = mentionId((user as { id?: unknown }).id);
          const caret = document.createElement("span");
          caret.className = "collaboration-carets__caret pointer-events-none relative -mx-px border-x";
          caret.dataset.caret = id ?? "";
          const label = document.createElement("span");
          label.className = "collaboration-carets__label absolute bottom-full -left-px rounded-sm px-1 text-xs font-semibold whitespace-nowrap text-white select-none";
          caret.append(label);
          paintCaret(caret, memberOf(id));
          return caret;
        },
        selectionBuilder: (user) => ({ class: "collaboration-carets__selection", style: `background-color: ${safeColor(memberOf((user as { id?: unknown }).id)?.avatar_color)}33` }),
      });
      // An exception here would abort the transaction that brings a colleague's text, and the editor's next
      // change would then overwrite it. Better no carets.
      const { state } = carets.spec;
      const guarded = new Plugin<DecorationSet>({
        ...carets.spec,
        state: {
          init: (config, s) => orNone(() => state!.init.call(carets, config, s)),
          apply: (tr, prev, before, after) => orNone(() => state!.apply.call(carets, tr, prev, before, after)),
        },
      });
      return [...(this.parent?.() ?? []).filter((p) => p.spec.key !== yCursorPluginKey), guarded];
    },
  });
}

function orNone(draw: () => DecorationSet): DecorationSet {
  try {
    return draw();
  } catch {
    return DecorationSet.empty;
  }
}
