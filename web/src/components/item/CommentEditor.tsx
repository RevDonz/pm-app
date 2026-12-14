"use client";

import { EditorContent, useEditor, type Editor as TipTapEditor } from "@tiptap/react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { docText } from "@/lib/comments";
import type { Json, Member } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import { buildExtensions } from "./Editor";
import { FILE_GUARD } from "./fileGuard";
import { MentionEnv, MentionListbox, type Popup } from "./mentionList";
import { COMMENT_PASTE_SCOPE } from "./usePasteToAttach";

const EMPTY_DOC = { type: "doc", content: [{ type: "paragraph" }] };

export interface CommentEditorProps {
  members: Member[];
  /** Accessible name of the textbox. */
  label: string;
  initialDoc?: Json;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Ctrl/Cmd+Enter. */
  onSubmit: () => void;
  /** Whether the text has any content, on every change. */
  onContent?: (hasText: boolean) => void;
  /** Whether the document differs from the one the editor started with, on every change. */
  onChanged?: (changed: boolean) => void;
  onEditor: (editor: TipTapEditor | null) => void;
}

/** A small TipTap input with @mentions, the same extension setup and suggestion list as the description. */
export function CommentEditor({ members, label, initialDoc, disabled = false, autoFocus = false, onSubmit, onContent, onChanged, onEditor }: CommentEditorProps) {
  const listId = useId();
  const [popup, setPopup] = useState<Popup | null>(null);
  const [env] = useState(() => new MentionEnv(setPopup));
  useEffect(() => {
    env.setMembers(members);
  }, [env, members]);
  const [extensions] = useState(() => buildExtensions(env));
  const [hasText, setHasText] = useState(() => docText(initialDoc ?? null).trim() !== "");
  const submitRef = useRef(onSubmit);
  // The document as TipTap normalised it, to tell a real edit from an untouched box.
  const baseline = useRef<string | null>(null);
  useEffect(() => {
    submitRef.current = onSubmit;
  }, [onSubmit]);

  const editor = useEditor({
    extensions,
    content: (initialDoc as object | null | undefined) ?? EMPTY_DOC,
    immediatelyRender: false,
    editable: !disabled,
    autofocus: autoFocus ? "end" : false,
    editorProps: {
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": label, class: "min-h-16 outline-none" },
      ...FILE_GUARD,
      handleKeyDown: (_view, e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          submitRef.current();
          return true;
        }
        return false;
      },
    },
    onCreate: ({ editor: ed }) => {
      baseline.current = JSON.stringify(ed.getJSON());
    },
    onUpdate: ({ editor: ed }) => {
      setHasText(docText(ed.getJSON()).trim() !== "");
      if (baseline.current !== null) onChanged?.(JSON.stringify(ed.getJSON()) !== baseline.current);
    },
  });

  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor, onEditor]);
  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);
  useEffect(() => {
    onContent?.(hasText);
  }, [hasText, onContent]);

  // Esc closes the suggestion list; with unsent text it does not close the panel either.
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    if (popup || hasText) dom.setAttribute("data-esc-scope", "");
    else dom.removeAttribute("data-esc-scope");
    dom.setAttribute("aria-controls", popup ? listId : "");
    dom.setAttribute("aria-expanded", String(!!popup));
    dom.setAttribute("aria-activedescendant", popup ? `${listId}-${popup.index}` : "");
  }, [editor, popup, hasText, listId]);

  const setBox = useCallback((el: HTMLElement | null) => env.setBox(el), [env]);

  return (
    // An image pasted here is announced as a task attachment, not a comment one (usePasteToAttach).
    <div ref={setBox} className="relative" {...{ [COMMENT_PASTE_SCOPE]: "comment" }}>
      <div
        className={cn(
          "rounded-control border border-border-strong bg-surface px-3 py-2 text-base text-text transition-colors duration-150 ease-out",
          "focus-within:border-accent hover:border-muted",
          "[&_.ProseMirror_p]:my-1 [&_.ProseMirror_ul]:list-disc [&_.ProseMirror_ul]:pl-5 [&_.ProseMirror_ol]:list-decimal [&_.ProseMirror_ol]:pl-5 [&_.ProseMirror]:break-words",
          disabled && "opacity-60",
        )}
      >
        <EditorContent editor={editor} />
      </div>
      {popup && <MentionListbox popup={popup} id={listId} />}
    </div>
  );
}
