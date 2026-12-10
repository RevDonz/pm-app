"use client";

import Mention from "@tiptap/extension-mention";
import type { SuggestionKeyDownProps, SuggestionProps } from "@tiptap/suggestion";
import { EditorContent, useEditor, type Editor as TipTapEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { suggestMembers, type MentionItem } from "@/lib/itemFields";
import { conflictText, reconcileDescription, saveDescription } from "@/lib/description";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Json, Member } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { PATCH_TIMEOUT_MS } from "./useItemPatch";

const EMPTY_DOC = { type: "doc", content: [{ type: "paragraph" }] };

export interface Popup {
  items: MentionItem[];
  index: number;
  left: number;
  top: number;
  pick: (item: MentionItem) => void;
}

/** What the (create-once) mention extension reads from the component, kept current by effects. */
export class MentionEnv {
  members: Member[] = [];
  /** The editor box, to place the list under the caret. */
  box: HTMLElement | null = null;
  constructor(readonly setPopup: (p: Popup | null) => void) {}
  setMembers(m: Member[]) {
    this.members = m;
  }
  setBox(el: HTMLElement | null) {
    this.box = el;
  }
}

export function buildExtensions(env: MentionEnv) {
  return [
    StarterKit,
    Mention.configure({
      HTMLAttributes: { class: "rounded-chip bg-accent/15 px-1 font-semibold text-accent-text" },
      renderText: ({ node }) => `@${node.attrs.label ?? node.attrs.id}`,
      renderHTML: ({ options, node }) => ["span", { ...options.HTMLAttributes, "data-type": "mention" }, `@${node.attrs.label ?? node.attrs.id}`],
      suggestion: {
        char: "@",
        items: ({ query }: { query: string }) => suggestMembers(env.members, query),
        command: ({ editor, range, props }: { editor: TipTapEditor; range: { from: number; to: number }; props: { id: string | null; label?: string | null } }) => {
          editor
            .chain()
            .focus()
            .insertContentAt(range, [{ type: "mention", attrs: { id: props.id, label: props.label } }, { type: "text", text: " " }])
            .run();
        },
        render: () => {
          let items: MentionItem[] = [];
          let index = 0;
          let pick: Popup["pick"] = () => {};
          let rect: SuggestionProps<MentionItem>["clientRect"];
          const show = () => {
            const at = rect?.();
            const w = env.box?.getBoundingClientRect();
            if (!items.length || !at || !w) return env.setPopup(null);
            // Below the caret, kept inside the editor box.
            env.setPopup({ items, index, left: Math.max(0, Math.min(at.left - w.left, w.width - 240)), top: at.bottom - w.top + 4, pick });
          };
          const take = (p: SuggestionProps<MentionItem>, resetIndex: boolean) => {
            items = p.items;
            pick = (it) => p.command(it);
            rect = p.clientRect;
            index = resetIndex ? 0 : Math.min(index, Math.max(items.length - 1, 0));
            show();
          };
          return {
            onStart: (p) => take(p, true),
            onUpdate: (p) => take(p, false),
            onKeyDown: ({ event }: SuggestionKeyDownProps) => {
              if (items.length === 0) return false;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                index = (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
                show();
                return true;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                pick(items[index]);
                return true;
              }
              return false;
            },
            onExit: () => env.setPopup(null),
          };
        },
      },
    }),
  ];
}

/** The @mention suggestion list under the caret. Rows are 44px tall on touch screens. */
export function MentionListbox({ popup, id }: { popup: Popup; id: string }) {
  return (
    <ul
      id={id}
      role="listbox"
      aria-label="Sebut anggota"
      style={{ left: popup.left, top: popup.top }}
      className="absolute z-10 w-60 rounded-card border border-border bg-surface p-1 shadow-card"
    >
      {popup.items.map((m, i) => (
        <li
          key={m.id}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === popup.index}
          onMouseDown={(e) => {
            e.preventDefault();
            popup.pick(m);
          }}
          className={cn("flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-sm md:min-h-0", i === popup.index && "bg-accent/15")}
        >
          <span className="font-semibold text-text">@{m.label}</span>
          <span className="truncate text-muted">{m.name}</span>
        </li>
      ))}
    </ul>
  );
}

export interface DescriptionEditorProps {
  item: Item;
  members: Member[];
  sync: ProjectSync;
  /** Name of whoever last changed this item from another session, for the notices. */
  remoteName: string | null;
  disabled?: boolean;
  /** Reports unsaved edits, so the panel can guard every way of closing. */
  onDirtyChange?: (dirty: boolean) => void;
}

/**
 * TipTap description with @mentions. Saved explicitly (Simpan or Ctrl/Cmd+Enter)
 * with `expected_version`; unsaved edits are never replaced by a remote change.
 */
export function DescriptionEditor({ item, members, sync, remoteName, disabled = false, onDirtyChange }: DescriptionEditorProps) {
  const listId = useId();
  const [popup, setPopup] = useState<Popup | null>(null);
  const [env] = useState(() => new MentionEnv(setPopup));
  useEffect(() => {
    env.setMembers(members);
  }, [env, members]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(false);
  const [conflict, setConflict] = useState<Item | null>(null);
  const [error, setError] = useState<string | null>(null);

  // What the editor was loaded from (the server's version and document) and what it looked like then.
  const loaded = useRef({ version: item.version, doc: item.description as Json | null, baseline: "" });
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveRef = useRef<(overwrite: boolean) => void>(() => {});

  const [extensions] = useState(() => buildExtensions(env));

  const editor = useEditor({
    extensions,
    content: (item.description as object | null) ?? EMPTY_DOC,
    immediatelyRender: false,
    editable: !disabled,
    editorProps: {
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Deskripsi", class: "min-h-32 outline-none" },
      handleKeyDown: (_view, e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          saveRef.current(false);
          return true;
        }
        return false;
      },
    },
    onCreate: ({ editor: ed }) => {
      // The document as TipTap normalised it is the clean state.
      loaded.current.baseline = JSON.stringify(ed.getJSON());
    },
    onUpdate: ({ editor: ed }) => {
      const base = loaded.current.baseline;
      const d = base !== "" && JSON.stringify(ed.getJSON()) !== base;
      dirtyRef.current = d;
      setDirty(d);
    },
  });

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);

  const markClean = useCallback(
    (ed: TipTapEditor, from: Item) => {
      loaded.current = { version: from.version, doc: from.description as Json | null, baseline: JSON.stringify(ed.getJSON()) };
      dirtyRef.current = false;
      setDirty(false);
      setNotice(false);
      setConflict(null);
      setError(null);
    },
    [],
  );

  /** Replaces the editor content with the server's description. */
  const load = useCallback(
    (ed: TipTapEditor, from: Item) => {
      ed.commands.setContent((from.description as object | null) ?? EMPTY_DOC, { emitUpdate: false });
      markClean(ed, from);
    },
    [markClean],
  );

  // First baseline, once the editor exists.
  useEffect(() => {
    if (editor && loaded.current.baseline === "") loaded.current.baseline = JSON.stringify(editor.getJSON());
  }, [editor]);

  // The live item changed (own save, another field, or someone else's edit).
  useEffect(() => {
    if (!editor || loaded.current.baseline === "") return;
    const r = reconcileDescription(
      { version: loaded.current.version, serverDoc: JSON.stringify(loaded.current.doc ?? null), dirty: dirtyRef.current },
      item,
    );
    if (r.kind === "bump") loaded.current.version = r.version;
    else if (r.kind === "replace") load(editor, item);
    else if (r.kind === "notice") setNotice(true);
  }, [editor, item, load]);

  const send = useCallback(
    (body: unknown) =>
      apiFetch<Item>(`/api/items/${encodeURIComponent(item.id)}`, { method: "PATCH", mutationId: newMutationId(), timeoutMs: PATCH_TIMEOUT_MS, json: body }),
    [item.id],
  );

  const save = useCallback(
    async (overwrite: boolean) => {
      // Same gates as the Simpan button, whichever way it is triggered; the ref stops a second call in the same frame.
      if (!editor || savingRef.current || sync.getState().resyncing) return;
      if (overwrite ? !conflict : !dirty || conflict) return;
      savingRef.current = true;
      const target = overwrite ? conflict : null;
      setSaving(true);
      setError(null);
      const sent = JSON.stringify(editor.getJSON());
      try {
        const res = await saveDescription(
          async (body) => {
            const dto = await send(body);
            // Before the live state moves on, so the editor does not see its own save as someone else's edit.
            loaded.current = { version: dto.version, doc: dto.description as Json | null, baseline: sent };
            sync.confirm(newMutationId(), { item: dto });
            return dto;
          },
          {
            doc: editor.isEmpty ? null : (editor.getJSON() as Json),
            expectedVersion: target?.version ?? loaded.current.version,
            loadedDoc: target ? (target.description as Json | null) : loaded.current.doc,
            overwrite: !!target,
          },
        );
        if (res.kind === "saved") {
          loaded.current = { version: res.item.version, doc: res.item.description as Json | null, baseline: sent };
          const stillDirty = JSON.stringify(editor.getJSON()) !== sent;
          dirtyRef.current = stillDirty;
          setDirty(stillDirty);
          setNotice(false);
          setConflict(null);
        } else if (res.kind === "conflict") {
          setConflict(res.item);
        } else {
          setError(res.message);
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Gagal menyimpan deskripsi");
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [conflict, dirty, editor, send, sync],
  );
  useEffect(() => {
    saveRef.current = (overwrite) => void save(overwrite);
  }, [save]);

  const loadLatest = () => {
    if (!editor || !conflict) return;
    // The 409 body is only as new as that response; the live item may be newer.
    const latest = sync.getState().items.get(item.id) ?? conflict;
    load(editor, latest.version >= conflict.version ? latest : conflict);
    sync.confirm(newMutationId(), { item: conflict });
  };

  // Esc while the suggestion list is open closes the list, not the panel.
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    // Esc closes the list, or does nothing while there are unsaved edits (closing asks first).
    if (popup || dirty) dom.setAttribute("data-esc-scope", "");
    else dom.removeAttribute("data-esc-scope");
    dom.setAttribute("aria-controls", popup ? listId : "");
    dom.setAttribute("aria-expanded", String(!!popup));
    dom.setAttribute("aria-activedescendant", popup ? `${listId}-${popup.index}` : "");
  }, [editor, popup, dirty, listId]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  return (
    <section aria-labelledby={`${listId}-title`} className="flex flex-col gap-2">
      <h3 id={`${listId}-title`} className="text-sm font-semibold text-text">
        Deskripsi
      </h3>
      <div
        ref={(el) => {
          env.setBox(el);
        }}
        className="relative"
      >
        <div
          className={cn(
            "rounded-control border bg-surface px-3 py-2 text-base text-text transition-colors duration-150 ease-out",
            "focus-within:border-accent hover:border-muted border-border-strong",
            "[&_.ProseMirror_p]:my-1 [&_.ProseMirror_ul]:list-disc [&_.ProseMirror_ul]:pl-5 [&_.ProseMirror_ol]:list-decimal [&_.ProseMirror_ol]:pl-5",
            "[&_.ProseMirror_h1]:text-xl [&_.ProseMirror_h1]:font-bold [&_.ProseMirror_h2]:text-lg [&_.ProseMirror_h2]:font-bold [&_.ProseMirror_h3]:font-bold",
            "[&_.ProseMirror_code]:rounded [&_.ProseMirror_code]:bg-bg [&_.ProseMirror_code]:px-1 [&_.ProseMirror_pre]:overflow-x-auto [&_.ProseMirror_pre]:rounded-control [&_.ProseMirror_pre]:bg-bg [&_.ProseMirror_pre]:p-2",
            "[&_.ProseMirror_blockquote]:border-l-4 [&_.ProseMirror_blockquote]:border-border [&_.ProseMirror_blockquote]:pl-3",
            "[&_.ProseMirror]:break-words",
            disabled && "opacity-60",
          )}
        >
          <EditorContent editor={editor} />
        </div>
        {popup && <MentionListbox popup={popup} id={listId} />}
      </div>

      {notice && !conflict && (
        <p role="status" className="text-xs text-muted">
          Ada perubahan dari {remoteName ?? "orang lain"}. Simpan akan meminta Anda memilih versi.
        </p>
      )}
      {conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control bg-danger-bg px-3 py-2 text-sm text-danger">
          <span className="font-semibold">{conflictText(remoteName)}</span>
          <Button variant="secondary" onClick={loadLatest} disabled={saving}>
            Muat versi terbaru
          </Button>
          <Button variant="danger" onClick={() => void save(true)} loading={saving}>
            Timpa
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs font-semibold text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button onClick={() => void save(false)} disabled={!dirty || disabled || !!conflict} loading={saving && !conflict}>
          Simpan
        </Button>
        <span className="text-xs text-muted">{dirty ? "Belum disimpan · Ctrl+Enter" : "Ketik @ untuk menyebut anggota"}</span>
      </div>
    </section>
  );
}
