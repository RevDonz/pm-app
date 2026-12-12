"use client";

import { Extension } from "@tiptap/core";
import { isAllowedUri } from "@tiptap/extension-link";
import Mention from "@tiptap/extension-mention";
import type { SuggestionKeyDownProps, SuggestionProps } from "@tiptap/suggestion";
import { EditorContent, useEditor, type Editor as TipTapEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { pastedImages } from "@/lib/attachments";
import { suggestMembers, type MentionItem } from "@/lib/itemFields";
import { conflictText, reconcileDescription, saveDescription } from "@/lib/description";
import { setCachedDescription } from "@/lib/descriptionCache";
import { allowDrafts, clearDraft, draftAgeText, draftsDiscarded, loadDraft, saveDraft, type Draft } from "@/lib/descriptionDraft";
import { useAppOutdated } from "@/lib/protocol";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, ItemFull, Json, Member } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { openLinks } from "@/components/ui/openLinks";
import { RichText } from "./RichText";
import type { ItemDescription } from "./useItemDescription";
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
    StarterKit.configure({ link: { openOnClick: false } }),
    // TipTap's own click handler opens links without noopener. A refused href is an empty one here.
    Extension.create({ name: "openLinks", addProseMirrorPlugins: () => [openLinks((href) => !!isAllowedUri(href))] }),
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

/**
 * editorProps for both editors: an image paste or a file drop never goes into
 * the text (spec §5.6 "Ruling (tempel)"; there is no image node). Inside the
 * item panel usePasteToAttach takes them first and uploads them as
 * attachments; this only makes sure nothing reaches the document (or the
 * browser's "open the dropped file") when the panel does not take them, e.g.
 * on an archived task. A paste that carries text stays a text paste.
 */
export const FILE_GUARD = {
  handlePaste: (_view: unknown, e: ClipboardEvent) => pastedImages(e.clipboardData).length > 0,
  handleDrop: (_view: unknown, e: DragEvent) => (e.dataTransfer?.files?.length ?? 0) > 0,
};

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
  /** The signed-in user: drafts are theirs alone. */
  userId: string;
  /** The description doc of `item` (useItemDescription); the store's items carry none. */
  description: ItemDescription;
  members: Member[];
  sync: ProjectSync;
  /** Name of whoever last changed this item from another session, for the notices. */
  remoteName: string | null;
  disabled?: boolean;
  /** Reports unsaved edits, so the panel can guard every way of closing. */
  onDirtyChange?: (dirty: boolean) => void;
  /** A read-only task (archived, or of an archived project): the doc as text, no editor (spec §5.3). */
  readOnly?: boolean;
}

/** A read-only task without a description (none, or a document of empty paragraphs). */
export const NO_DESCRIPTION = "Belum ada deskripsi.";

/** Whether a description document holds anything to show: text that is not blank, or any node but paragraphs and breaks. */
export function docHasContent(doc: Json): boolean {
  const walk = (n: unknown): boolean => {
    if (!n || typeof n !== "object") return false;
    const node = n as { type?: string; text?: string; content?: unknown[] };
    if (node.type === "text") return (node.text ?? "").trim() !== "";
    if (node.type && !["doc", "paragraph", "hardBreak"].includes(node.type)) return true;
    return (node.content ?? []).some(walk);
  };
  return walk(doc);
}

/** Unsaved edits reach sessionStorage this long after the last keystroke (and at once on pagehide/unmount). */
export const DRAFT_DEBOUNCE_MS = 500;

export const RELOAD_TO_EDIT = "Muat ulang halaman untuk menyunting deskripsi.";

const FRAME = "rounded-control border border-border-strong bg-surface px-3 py-2";

/**
 * The description section: a skeleton while the doc loads (only after
 * SKELETON_DELAY_MS, so a fast load never flashes), an error with "Coba lagi",
 * or the editor once the doc is there.
 */
export function DescriptionEditor({ item, userId, description, members, sync, remoteName, disabled = false, onDirtyChange, readOnly = false }: DescriptionEditorProps) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2">
      <h3 id={titleId} className="text-sm font-semibold text-text">
        Deskripsi
      </h3>
      {description.state === "ready" && readOnly ? (
        <div data-description-text className="text-base text-text">
          {item.has_description !== false && description.doc && docHasContent(description.doc) ? (
            <RichText doc={description.doc} />
          ) : (
            <p className="text-sm text-muted">{NO_DESCRIPTION}</p>
          )}
        </div>
      ) : description.state === "ready" ? (
        <>
          <LoadedEditor
            item={item}
            userId={userId}
            description={description}
            members={members}
            sync={sync}
            remoteName={remoteName}
            disabled={disabled}
            onDirtyChange={onDirtyChange}
          />
          {description.error && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-xs font-semibold text-danger">
              <span>{description.error}</span>
              <Button variant="secondary" onClick={description.refetch}>
                Coba lagi
              </Button>
            </div>
          )}
        </>
      ) : description.state === "error" ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-control bg-danger-bg px-3 py-2 text-sm text-danger">
          <span className="font-semibold">{description.error}</span>
          <Button variant="secondary" onClick={description.retry}>
            Coba lagi
          </Button>
        </div>
      ) : description.showSkeleton ? (
        <div role="status" aria-busy="true" className={FRAME}>
          <span className="sr-only">Memuat deskripsi…</span>
          <div aria-hidden="true" className="flex min-h-32 flex-col gap-2.5 py-1.5">
            {[100, 92, 60].map((w) => (
              <div key={w} data-skeleton-line style={{ width: `${w}%` }} className="h-4 rounded bg-border motion-safe:animate-pulse" />
            ))}
          </div>
        </div>
      ) : (
        // The first 150 ms: keep the space, show nothing.
        <div aria-hidden="true" className={cn(FRAME, "border-transparent bg-transparent")}>
          <div className="min-h-32" />
        </div>
      )}
    </section>
  );
}

/**
 * TipTap description with @mentions. Saved explicitly (Simpan or Ctrl/Cmd+Enter)
 * with `expected_description_rev`; unsaved edits are never replaced by a remote
 * change. Read-only once the server runs a newer protocol (or answered
 * reload_required): this bundle may not write the description any more.
 */
function LoadedEditor({ item, userId, description, members, sync, remoteName, disabled = false, onDirtyChange }: DescriptionEditorProps) {
  const listId = useId();
  const [popup, setPopup] = useState<Popup | null>(null);
  const [env] = useState(() => new MentionEnv(setPopup));
  useEffect(() => {
    env.setMembers(members);
  }, [env, members]);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(false);
  const [conflict, setConflict] = useState<ItemFull | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outdated = useAppOutdated();
  const [reloadRequired, setReloadRequired] = useState(false);
  const locked = outdated || reloadRequired;
  const editable = !disabled && !locked;

  // What the editor was loaded from (the server's rev and document) and what it looked like then.
  const loaded = useRef({ rev: description.rev, doc: description.doc, baseline: "" });
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveRef = useRef<(overwrite: boolean) => void>(() => {});
  const { refetch } = description;

  // Draft persistence: the latest unsaved doc waits for the debounce; pagehide/unmount write it at once.
  const [draft, setDraft] = useState<(Draft & { age: string }) | null>(null);
  const pendingDraft = useRef<{ doc: Json; rev: number } | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The rev a restored (older) draft started from; its later edits keep that rev so the conflict is not forgotten. */
  const draftRev = useRef<number | null>(null);
  const flushDraft = useCallback(() => {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    const p = pendingDraft.current;
    pendingDraft.current = null;
    if (p && !draftsDiscarded(item.id)) saveDraft(item.id, userId, p.doc, p.rev);
  }, [item.id, userId]);
  const queueDraft = useCallback(
    (doc: Json) => {
      pendingDraft.current = { doc, rev: draftRev.current ?? loaded.current.rev };
      if (draftTimer.current) clearTimeout(draftTimer.current);
      draftTimer.current = setTimeout(flushDraft, DRAFT_DEBOUNCE_MS);
    },
    [flushDraft],
  );
  /** Nothing unsaved any more (saved, reverted, or replaced by the server's text): forget the draft. */
  const dropDraft = useCallback(() => {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    pendingDraft.current = null;
    clearDraft(item.id, userId);
  }, [item.id, userId]);

  const [extensions] = useState(() => buildExtensions(env));

  const editor = useEditor({
    extensions,
    content: (description.doc as object | null) ?? EMPTY_DOC,
    immediatelyRender: false,
    editable,
    editorProps: {
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Deskripsi", class: "min-h-32 outline-none" },
      ...FILE_GUARD,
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
      const was = dirtyRef.current;
      dirtyRef.current = d;
      setDirty(d);
      if (d || was) setDraft(null); // typing supersedes an offer to restore
      if (d) queueDraft(ed.getJSON() as Json);
      else if (was) dropDraft(); // edited back to the saved text
    },
  });

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  const markClean = useCallback((ed: TipTapEditor, doc: Json | null, rev: number) => {
    loaded.current = { rev, doc, baseline: JSON.stringify(ed.getJSON()) };
    dirtyRef.current = false;
    draftRev.current = null;
    setDirty(false);
    setNotice(false);
    setConflict(null);
    setError(null);
    dropDraft();
  }, [dropDraft]);

  /** Replaces the editor content with the server's description at `rev`. */
  const load = useCallback(
    (ed: TipTapEditor, doc: Json | null, rev: number) => {
      ed.commands.setContent((doc as object | null) ?? EMPTY_DOC, { emitUpdate: false });
      markClean(ed, doc, rev);
    },
    [markClean],
  );

  // First baseline, once the editor exists.
  useEffect(() => {
    if (editor && loaded.current.baseline === "") loaded.current.baseline = JSON.stringify(editor.getJSON());
  }, [editor]);

  /** The live item may hold a newer description: reload a clean editor, only flag one with unsaved edits. */
  const reconcile = useCallback(
    (it: Pick<Item, "description_rev">) => {
      const r = reconcileDescription({ rev: loaded.current.rev, dirty: dirtyRef.current }, it);
      if (r.kind === "refetch") refetch();
      else if (r.kind === "notice") setNotice(true);
    },
    [refetch],
  );

  // The live item changed (own save, another field, or someone else's edit).
  const seenItem = useRef<Item | null>(null);
  useEffect(() => {
    if (!editor || loaded.current.baseline === "" || seenItem.current === item) return;
    const first = seenItem.current === null;
    seenItem.current = item;
    // Just loaded from the server for this very item: an unknown rev has nothing newer to offer.
    if (first && item.description_rev === undefined) return;
    // A save in flight reconciles when it is done (its own echo is not someone else's edit).
    if (savingRef.current) return;
    reconcile(item);
  }, [editor, item, reconcile]);

  // A (re)fetched doc arrived, or the edits that kept it out were undone (`dirty`: a clean editor never stays behind).
  useEffect(() => {
    if (!editor || loaded.current.baseline === "" || description.rev <= loaded.current.rev) return;
    if (dirtyRef.current) setNotice(true);
    else load(editor, description.doc, description.rev);
  }, [editor, description.doc, description.rev, dirty, load]);

  const send = useCallback(
    (body: unknown) =>
      apiFetch<ItemFull>(`/api/items/${encodeURIComponent(item.id)}`, { method: "PATCH", mutationId: newMutationId(), timeoutMs: PATCH_TIMEOUT_MS, json: body }),
    [item.id],
  );

  const save = useCallback(
    async (overwrite: boolean) => {
      // Same gates as the Simpan button, whichever way it is triggered; the ref stops a second call in the same frame.
      if (!editor || savingRef.current || locked || sync.getState().resyncing) return;
      if (overwrite ? !conflict : !dirtyRef.current || conflict) return;
      savingRef.current = true;
      const target = overwrite ? conflict : null;
      setSaving(true);
      setError(null);
      const sent = JSON.stringify(editor.getJSON());
      try {
        const res = await saveDescription(
          async (body) => {
            const dto = await send(body);
            const rev = dto.description_rev ?? loaded.current.rev;
            // Before the live state moves on, so the editor does not see its own save as someone else's edit.
            loaded.current = { rev, doc: dto.description ?? null, baseline: sent };
            setCachedDescription(item.id, rev, dto.description ?? null);
            sync.confirm(newMutationId(), { item: dto });
            return dto;
          },
          {
            doc: editor.isEmpty ? null : (editor.getJSON() as Json),
            expectedRev: target?.description_rev ?? loaded.current.rev,
            loadedDoc: target ? target.description : loaded.current.doc,
            overwrite: !!target,
          },
        );
        if (res.kind === "saved") {
          const stillDirty = JSON.stringify(editor.getJSON()) !== sent;
          dirtyRef.current = stillDirty;
          draftRev.current = null;
          setDirty(stillDirty);
          setNotice(false);
          setConflict(null);
          if (stillDirty) queueDraft(editor.getJSON() as Json);
          else dropDraft();
        } else if (res.kind === "conflict") {
          if (typeof res.item.description_rev === "number") setCachedDescription(item.id, res.item.description_rev, res.item.description ?? null);
          setConflict(res.item);
        } else if (res.kind === "reload_required") {
          setReloadRequired(true);
        } else {
          setError(res.message);
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Gagal menyimpan deskripsi");
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
      // Someone may have changed it while the save was in flight.
      const live = sync.getState().items.get(item.id);
      if (live && live.description_rev !== undefined) reconcile(live);
    },
    [conflict, dropDraft, editor, item.id, locked, queueDraft, reconcile, send, sync],
  );
  useEffect(() => {
    saveRef.current = (overwrite) => void save(overwrite);
  }, [save]);

  const loadLatest = () => {
    if (!editor || !conflict) return;
    load(editor, conflict.description ?? null, conflict.description_rev ?? loaded.current.rev);
    sync.confirm(newMutationId(), { item: conflict });
    // The 409 body is only as new as that response; the live item may be newer still.
    const live = sync.getState().items.get(item.id);
    if (live?.description_rev !== undefined && live.description_rev > loaded.current.rev) refetch();
  };

  // Drafts: offer the one left by an earlier visit once the editor holds the loaded description.
  useEffect(() => {
    if (!editor) return;
    allowDrafts(item.id);
    const d = loadDraft(item.id, userId);
    if (!d) return;
    if (JSON.stringify(d.doc) === loaded.current.baseline || JSON.stringify(d.doc) === JSON.stringify(editor.getJSON())) {
      clearDraft(item.id, userId);
      return;
    }
    setDraft({ ...d, age: draftAgeText(d.savedAt, Date.now()) });
    // Once per editor: later edits replace the offer (onUpdate), they do not bring it back.
  }, [editor, item.id, userId]);

  useEffect(() => {
    window.addEventListener("pagehide", flushDraft);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      flushDraft();
    };
  }, [flushDraft]);

  // Leaving with unsaved edits asks first (the draft above is the safety net, not a licence to drop the question).
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const restoreDraft = () => {
    if (!editor || !draft) return;
    const rev = loaded.current.rev;
    editor.commands.setContent(draft.doc as object, { emitUpdate: false });
    const d = JSON.stringify(editor.getJSON()) !== loaded.current.baseline;
    dirtyRef.current = d;
    setDirty(d);
    setDraft(null);
    if (!d) return dropDraft();
    if (draft.rev !== rev) {
      // The text was started from an older description: the same choice as after a 409.
      draftRev.current = draft.rev;
      setConflict({ ...item, description: loaded.current.doc, description_rev: rev, has_description: loaded.current.doc !== null });
    }
    queueDraft(editor.getJSON() as Json);
  };

  const discardOffered = () => {
    setDraft(null);
    clearDraft(item.id, userId);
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
    <>
      {draft && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-control bg-accent/10 px-3 py-2 text-sm text-text">
          <span>Ada draf deskripsi yang belum disimpan ({draft.age}).</span>
          <Button onClick={restoreDraft} disabled={!editable}>
            Pulihkan
          </Button>
          <Button variant="secondary" onClick={discardOffered}>
            Buang draf
          </Button>
        </div>
      )}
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
            !editable && "opacity-60",
          )}
        >
          <EditorContent editor={editor} />
        </div>
        {popup && <MentionListbox popup={popup} id={listId} />}
      </div>

      {locked && (
        <p role="status" className="text-xs font-semibold text-muted">
          {RELOAD_TO_EDIT}
        </p>
      )}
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
          <Button variant="danger" onClick={() => void save(true)} loading={saving} disabled={locked}>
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
        <Button onClick={() => void save(false)} disabled={!dirty || disabled || locked || !!conflict} loading={saving && !conflict}>
          Simpan
        </Button>
        <span className="text-xs text-muted">{dirty ? "Belum disimpan · Ctrl+Enter" : "Ketik @ untuk menyebut anggota"}</span>
      </div>
    </>
  );
}
