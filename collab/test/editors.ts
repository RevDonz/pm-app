import { Editor, type Extensions } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import Link from "@tiptap/extension-link";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Mention from "@tiptap/extension-mention";
import type { Node as PMNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import * as Y from "yjs";
import { chars, copyOf, misfit, random, Room } from "./ydoc.js";

type Random = ReturnType<typeof random>;
const dom = globalThis as unknown as { document: { createElement(tag: string): unknown; body: { innerHTML: string } } };

/** The nodes, marks and behaviour of the web's page editor (pageSchema.ts), without its looks. */
function extensions(doc: Y.Doc, provider: object): Extensions {
  return [
    StarterKit.extend({
      addExtensions() {
        return (this.parent?.() ?? []).map((e) => (e.name === "code" ? (e as typeof Link).extend({ excludes: "code" }) : e));
      },
    }).configure({ underline: false, link: false, undoRedo: false, trailingNode: false, heading: { levels: [1, 2, 3] } }),
    Link.extend({ addAttributes: () => ({ href: { default: null } }) }).configure({ autolink: false }),
    Mention.extend({ addAttributes: () => ({ id: { default: null } }) }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Collaboration.configure({ document: doc, field: "default", provider }),
  ];
}

/** collab with one page, and what it must never do. */
export class Server {
  readonly room = new Room(new Y.Doc());
  tabs: Tab[] = [];
  faults: string[] = [];
  refusals: string[] = [];
  receive(update: Uint8Array, from: string): void {
    const plain = copyOf(this.room.doc);
    const before = this.room.refused.length;
    const out = this.room.apply(update);
    if (!out) {
      this.refusals.push(`${from}: ${this.room.refused[before]}`);
      return;
    }
    Y.applyUpdate(plain, update);
    if (chars(plain) !== chars(this.room.doc)) this.faults.push(`the repair changed the text after ${from}`);
    const wrong = misfit(this.room.doc);
    if (wrong) this.faults.push(`after ${from} the page does not fit: ${wrong}`);
    for (const t of this.tabs) if (t.online) t.inbox.push(out);
  }
}

/** A browser tab: a real editor, a provider that sends in batches, and a network that delays and breaks. */
export class Tab {
  readonly doc = new Y.Doc();
  editor!: Editor;
  online = false;
  locked = false;
  inbox: Uint8Array[] = [];
  private outbox: Uint8Array[] = [];
  private batch: Uint8Array[] = [];
  private readonly provider = { document: this.doc };

  constructor(
    private readonly server: Server,
    readonly name: string,
    clientID: number,
  ) {
    this.doc.clientID = clientID;
    this.doc.on("update", (u: Uint8Array, origin: unknown) => origin !== this.provider && this.batch.push(u));
    this.connect();
    this.mount();
  }
  mount(): void {
    this.editor?.destroy();
    this.locked = false;
    this.editor = new Editor({
      element: dom.document.createElement("div") as never,
      extensions: extensions(this.doc, this.provider),
      enableContentCheck: true,
      // What we did ourselves can leave something empty until collab's answer arrives.
      onContentError: () => (this.locked = true),
    });
  }
  connect(): void {
    this.disconnect();
    this.online = true;
    // Hocuspocus asks for the tab's changes before it sends the page.
    this.server.receive(Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(this.server.room.doc)), `${this.name} (connecting)`);
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(this.server.room.doc, Y.encodeStateVector(this.doc)), this.provider);
  }
  /** What was not sent is in the document only. */
  disconnect(): void {
    this.online = false;
    this.inbox = [];
    this.outbox = [];
    this.batch = [];
  }
  flush(): void {
    if (this.online && this.batch.length > 0) this.outbox.push(Y.mergeUpdates(this.batch.splice(0)));
  }
  send(): boolean {
    const u = this.outbox.shift();
    if (u) this.server.receive(u, this.name);
    return u !== undefined;
  }
  read(): boolean {
    const u = this.inbox.shift();
    if (u) Y.applyUpdate(this.doc, u, this.provider);
    return u !== undefined;
  }
  /** Something happens: the person does `act`, or the network does something. */
  step(r: Random, act: () => void): void {
    const q = r.int(100);
    if (q < 55) {
      if (this.locked) this.mount();
      try {
        act();
      } catch (err) {
        // A command of TipTap that fails in an odd selection leaves the editor half way.
        if (!/TransformError|RangeError/.test(String((err as Error).stack).slice(0, 60))) throw err;
        this.mount();
      }
    } else if (q < 68) this.flush();
    else if (q < 80) this.send();
    else if (q < 94) this.read();
    else if (this.online) this.disconnect();
    else this.connect();
  }
}

/** Everything arrives. */
export function settle(server: Server): void {
  for (let round = 0; round < 8; round++) {
    for (const t of server.tabs) {
      if (!t.online) t.connect();
      t.flush();
      while (t.send());
    }
    for (const t of server.tabs) while (t.read());
  }
  for (const t of server.tabs) if (t.locked) t.mount();
}

export function open(people: number, seed: number, html: string): Server {
  const server = new Server();
  for (let i = 0; i < people; i++) server.tabs.push(new Tab(server, `tab ${i}`, 1_000 * (i + 1) + (seed % 997)));
  server.tabs[0]!.editor.commands.insertContent(html);
  settle(server);
  return server;
}
export function close(server: Server): void {
  for (const t of server.tabs.splice(0)) {
    t.editor.destroy();
    t.doc.destroy();
  }
  dom.document.body.innerHTML = "";
}

/** Types characters that nobody has typed before. */
export function type(tab: Tab, r: Random, char: () => string): void {
  const size = tab.editor.state.doc.content.size;
  tab.editor.commands.setTextSelection(r.int(size + 1));
  for (let n = 1 + r.int(3); n > 0; n--) tab.editor.view.dispatch(tab.editor.state.tr.insertText(char()));
}

const KEYS = ["Enter", "Enter", "Backspace", "Tab", "Shift-Tab"];
/** One thing a person does in the editor. */
export function anything(tab: Tab, r: Random, char: () => string): void {
  const { commands, state, view } = tab.editor;
  if (r.chance(0.25)) return type(tab, r, char);
  const size = state.doc.content.size;
  const from = r.int(size + 1);
  commands.setTextSelection({ from, to: r.chance(0.6) ? from : Math.min(size, from + r.int(12)) });
  const around = () => tab.editor.state.selection.$from;
  const actions: Array<() => unknown> = [
    ...KEYS.map((key) => () => (commands.setTextSelection(from), commands.keyboardShortcut(key))),
    // Backspace at the start of a block joins and lifts.
    () => (commands.setTextSelection(from), commands.setTextSelection(around().start()), commands.keyboardShortcut("Backspace")),
    () => (commands.setTextSelection(from), commands.setTextSelection(around().start()), commands.keyboardShortcut("Backspace")),
    () => (tab.editor.state.selection.empty ? around().parentOffset > 0 && view.dispatch(tab.editor.state.tr.delete(around().pos - 1, around().pos)) : commands.deleteSelection()),
    () => commands.toggleBulletList(),
    () => commands.toggleOrderedList(),
    () => commands.toggleTaskList(),
    () => commands.toggleBlockquote(),
    () => commands.toggleCodeBlock(),
    () => commands.toggleHeading({ level: r.pick([1, 2, 3] as const) }),
    () => commands.toggleBold(),
    () => commands.toggleItalic(),
    () => commands.toggleCode(),
    () => commands.setLink({ href: `https://a.b/${r.int(3)}` }),
    () => commands.setHorizontalRule(),
    () => commands.setHardBreak(),
    () => commands.insertContent({ type: "mention", attrs: { id: "01937a2c-1b2c-7d3e-8f40-123456789abc" } }),
    () => commands.clearNodes(),
    () => commands.undo(),
    () => commands.undo(),
    () => commands.redo(),
    () => deleteBlock(tab, r),
    () => deleteBlock(tab, r),
    () => (commands.selectAll(), commands.deleteSelection()),
  ];
  r.pick(actions)();
}
function deleteBlock(tab: Tab, r: Random): void {
  const { $from } = tab.editor.state.selection;
  if ($from.depth === 0) return;
  tab.editor.commands.setNodeSelection($from.before(1 + r.int($from.depth)));
  tab.editor.commands.deleteSelection();
}

/** What the editor shows. A mark on a break or a mention exists only in the tab that set it: y-tiptap does not store it. */
export const outline = (doc: PMNode) => JSON.stringify(doc.toJSON(), (_key, v: unknown) => (typeof v === "object" && v !== null && "marks" in v && (v as { type?: string }).type !== "text" ? { ...v, marks: undefined } : v));
