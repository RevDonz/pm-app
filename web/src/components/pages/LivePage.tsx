"use client";

import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { useEffect, useId, useState } from "react";
import type * as Y from "yjs";
import { FILE_GUARD } from "@/components/item/fileGuard";
import { MentionEnv, MentionListbox, mentionPopup, type Popup } from "@/components/item/mentionList";
import { suggestMembers } from "@/lib/itemFields";
import type { Member } from "@/lib/types";
import type { PageProvider } from "./pageProvider";
import { pageExtensions, redrawMembers } from "./pageSchema";

const PLACEHOLDER = "Mulai menulis… Ketik @ untuk menyebut anggota tim.";
const noMatch = (q: string) => `Tidak ada anggota bernama "${q}".`;
/** Room for the sticky bar above and the phone's format bar below, when the caret is scrolled into view. */
const CARET_ROOM = { top: 72, bottom: 72, left: 0, right: 0 };

/** The members as the extensions read them: those are made once, the members change. */
class PageEnv extends MentionEnv {
  byId: Map<string, Member>;
  constructor(members: Map<string, Member>, setPopup: (p: Popup | null) => void) {
    super(setPopup);
    this.byId = members;
    this.setMembers([...members.values()]);
  }
  update(members: Map<string, Member>) {
    this.byId = members;
    this.setMembers([...members.values()]);
  }
}

export interface LivePageProps {
  doc: Y.Doc;
  provider: PageProvider;
  members: Map<string, Member>;
  me: { id: string; name: string; color: string };
  editable: boolean;
  /** The page does not fit this editor's schema; it has locked itself. Not called from inside Yjs. */
  onMisfit: () => void;
  onEditor: (editor: Editor | null) => void;
  /** Alt+F10. */
  onToolbar: () => void;
}

/** The text itself, live. Mounted once the document is in sync: before that an empty page would show. */
export function LivePage({ doc, provider, members, me, editable, onMisfit, onEditor, onToolbar }: LivePageProps) {
  const listId = useId();
  const [popup, setPopup] = useState<Popup | null>(null);
  const [env] = useState(() => new PageEnv(members, setPopup));
  const [extensions] = useState(() =>
    pageExtensions({
      members: () => env.byId,
      placeholder: PLACEHOLDER,
      mentions: { items: ({ query }) => suggestMembers(env.members, query), render: mentionPopup(env, { empty: noMatch, flip: true }) as never },
      collaboration: { document: doc, provider, user: me, onMisfit: () => void setTimeout(onMisfit) },
    }),
  );

  const editor = useEditor({
    extensions,
    editable,
    immediatelyRender: false,
    editorProps: {
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Isi halaman", class: "page-text min-h-[50dvh] pb-24 outline-none break-words" },
      scrollMargin: CARET_ROOM,
      scrollThreshold: CARET_ROOM,
      ...FILE_GUARD,
      handleKeyDown: (_view, e) => {
        if (e.key !== "F10" || !e.altKey) return false;
        onToolbar();
        return true;
      },
    },
  });

  useEffect(() => {
    editor?.setEditable(editable, false);
    if (editable) editor?.view.dom.removeAttribute("aria-readonly");
    else editor?.view.dom.setAttribute("aria-readonly", "true");
  }, [editor, editable]);
  useEffect(() => {
    env.update(members);
    if (editor) redrawMembers(editor.view.dom, members);
  }, [env, editor, members]);
  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor, onEditor]);
  useEffect(() => {
    if (!editor) return;
    const { dom } = editor.view;
    const list = popup && popup.items.length > 0;
    if (list) {
      dom.setAttribute("aria-controls", listId);
      dom.setAttribute("aria-expanded", "true");
      dom.setAttribute("aria-activedescendant", `${listId}-${popup.index}`);
    } else for (const a of ["aria-controls", "aria-expanded", "aria-activedescendant"]) dom.removeAttribute(a);
  }, [editor, popup, listId]);

  return (
    <div ref={(el) => env.setBox(el)} className="relative">
      {/* Cuts off the name on a colleague's caret at the right edge, which would else scroll the page sideways. The
          margins keep the clip clear of the focus rings and of the wide touch area of a task's checkbox (left). */}
      <EditorContent editor={editor} className="-ml-5 -mr-1 overflow-x-clip pr-1 pl-5 text-base text-text" />
      {popup && <MentionListbox popup={popup} id={listId} />}
    </div>
  );
}
