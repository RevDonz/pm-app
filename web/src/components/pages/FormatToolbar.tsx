"use client";

import { type Editor, useEditorState } from "@tiptap/react";
import { Bold, Code, Heading1, Italic, Link2, List, ListTodo, type LucideIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/components/ui/cn";

interface Tool {
  name: string;
  keys?: string;
  Icon: LucideIcon;
  active: (e: Editor) => boolean;
  run: (e: Editor, openLink: () => void) => void;
}

/** Several lines of code are a block; a word within a line is marked in place. */
const isInline = (e: Editor) => !e.state.selection.empty && e.state.selection.$from.sameParent(e.state.selection.$to);

const TOOLS: Tool[] = [
  { name: "Tebal", keys: "Ctrl B", Icon: Bold, active: (e) => e.isActive("bold"), run: (e) => e.chain().focus().toggleBold().run() },
  { name: "Miring", keys: "Ctrl I", Icon: Italic, active: (e) => e.isActive("italic"), run: (e) => e.chain().focus().toggleItalic().run() },
  {
    name: "Judul",
    Icon: Heading1,
    active: (e) => e.isActive("heading"),
    run: (e) => (e.isActive("heading") ? e.chain().focus().setParagraph().run() : e.chain().focus().setHeading({ level: 1 }).run()),
  },
  { name: "Daftar", Icon: List, active: (e) => e.isActive("bulletList"), run: (e) => e.chain().focus().toggleBulletList().run() },
  { name: "Daftar tugas", Icon: ListTodo, active: (e) => e.isActive("taskList"), run: (e) => e.chain().focus().toggleTaskList().run() },
  {
    name: "Kode",
    Icon: Code,
    active: (e) => e.isActive("code") || e.isActive("codeBlock"),
    run: (e) => (isInline(e) && !e.isActive("codeBlock") ? e.chain().focus().toggleCode().run() : e.chain().focus().toggleCodeBlock().run()),
  },
  { name: "Tautan", Icon: Link2, active: (e) => e.isActive("link"), run: (_e, openLink) => openLink() },
];

/**
 * The format buttons: one tab stop, the arrow keys move between them, Esc goes back to the text (Alt+F10 in the
 * text comes here). A press never takes the focus out of the text, or the phone's keyboard would close.
 */
export function FormatToolbar({ editor, onLink, className }: { editor: Editor; onLink: () => void; className?: string }) {
  const on = useEditorState({ editor, selector: ({ editor: e }) => (e ? TOOLS.map((t) => (t.active(e) ? 1 : 0)).join("") : "") });
  const [stop, setStop] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const go = (to: number) => {
    const n = (to + TOOLS.length) % TOOLS.length;
    setStop(n);
    box.current!.querySelectorAll("button")[n].focus();
  };
  return (
    <div
      ref={box}
      role="toolbar"
      aria-label="Format teks"
      data-format-toolbar=""
      className={cn("flex items-center", className)}
      onKeyDown={(e) => {
        const move = { ArrowRight: stop + 1, ArrowLeft: stop - 1, Home: 0, End: TOOLS.length - 1 }[e.key];
        if (move !== undefined) go(move);
        else if (e.key === "Escape") editor.commands.focus();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {TOOLS.map((t, i) => (
        <Tooltip key={t.name} content={t.keys ? `${t.name} (${t.keys})` : t.name}>
          <button
            type="button"
            aria-label={t.name}
            aria-pressed={on?.[i] === "1"}
            tabIndex={i === stop ? 0 : -1}
            onFocus={() => setStop(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => t.run(editor, onLink)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text aria-pressed:bg-accent/15 aria-pressed:text-accent-text md:size-9"
          >
            <t.Icon aria-hidden className="size-4" />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

function subscribeViewport(changed: () => void) {
  const vv = window.visualViewport;
  vv?.addEventListener("resize", changed);
  vv?.addEventListener("scroll", changed);
  return () => {
    vv?.removeEventListener("resize", changed);
    vv?.removeEventListener("scroll", changed);
  };
}

/** How much of the bottom of the window the on-screen keyboard covers (px). */
export function useKeyboardInset(): number {
  return useSyncExternalStore(
    subscribeViewport,
    () => {
      const vv = window.visualViewport;
      return vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    },
    () => 0,
  );
}
