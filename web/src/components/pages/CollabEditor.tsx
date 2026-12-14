"use client";

import { useQuery } from "@tanstack/react-query";
import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { cn } from "@/components/ui/cn";
import { ApiError } from "@/lib/api";
import { bannerFor, chipFor, CONNECT_GRACE_MS } from "@/lib/collab";
import { fetchPage } from "@/lib/pages";
import { showSnackbar } from "@/lib/snackbar";
import type { Json, Member } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { AccessRevokedDialog } from "./AccessRevokedDialog";
import type { KeptText, PageEnd } from "./collabSession";
import { copyAsText, pageText } from "./copyAsText";
import { CopyTextButton } from "./CopyTextButton";
import { EditorBoundary } from "./EditorBoundary";
import { EditorBanner } from "./EditorBanner";
import { EditorStatusChip } from "./EditorStatusChip";
import { FormatToolbar, useKeyboardInset } from "./FormatToolbar";
import { LinkDialog } from "./LinkDialog";
import { LivePage } from "./LivePage";
import { lostTextNotice } from "./lostTextNotice";
import { PageAwareness } from "./PageAwareness";
import { PageContent } from "./PageContent";
import { PageDeletedDialog } from "./PageDeletedDialog";
import { downloadFile, fileName, toMarkdown, toPlainText } from "./pageExport";
import { PAGE_FIELD } from "./pageGuard";
import { preparePrint, printPage, removePrintCopy } from "./pagePrint";
import { pageFits } from "./pageSchema";
import { PageTextSkeleton } from "./PageTextSkeleton";
import { useCollabPage } from "./useCollabPage";

/** A walk of the page takes ~80 ms at 2 MB: not after every letter of a colleague. */
const FITS_EVERY_MS = 1_000;
/** A misfit that collab has not mended by then needs a newer version of this tab. */
const MISFIT_STUCK_MS = 5_000;
/** An own delete leaves the page at once; a dialog then would only flash. Still here by then: something failed. */
const OWN_DELETE_MS = 6_000;

/** The text on screen as a file or on paper. The title is the caller's: its field is outside this chunk. */
export interface PageExport {
  markdown: (title: string) => void;
  text: (title: string) => void;
  print: (title: string) => void;
  /** Ctrl+P: the copy that the print styles show. */
  preparePrint: (title: string) => void;
}

export interface CollabEditorProps {
  pageId: string;
  projectId: string;
  /** "/p/KEY", or "" for a general page. */
  projectHref: string;
  title: string;
  members: Map<string, Member>;
  me: { id: string; name: string; avatar_color: string };
  /** null while there is no text on screen. */
  onExport: (actions: PageExport | null) => void;
}

/**
 * The text of the page and everything about its connection. This file and what it imports (TipTap, Yjs, the
 * provider) is one chunk of its own, loaded by PageEditor on this route only.
 */
export default function CollabEditor({ pageId, projectId, projectHref, title, members, me, onExport }: CollabEditorProps) {
  const router = useRouter();
  const base = `${projectHref}/pages`;
  const latestTitle = useRef(title);
  useEffect(() => {
    latestTitle.current = title;
  }, [title]);
  const onUnsent = (stuck: boolean) =>
    showSnackbar({
      text: `Ketikan Anda di "${latestTitle.current}" ${stuck ? "tidak bisa disimpan. Buka halaman itu untuk menyalinnya." : "belum tersimpan. Jangan tutup tab ini sampai tersambung lagi."}`,
      action: { label: "Buka halaman", run: () => router.push(`${base}/${pageId}`) },
    });
  const onLost = (kept: KeptText) => lostTextNotice(latestTitle.current, kept, members);
  const { doc, provider, input, flags, ended } = useCollabPage({ pageId, projectId, myUserId: me.id, onUnsent, onLost });
  const chip = chipFor(input);
  const banner = bannerFor(input);

  // Only to be read, and never written into `doc`: until collab answers, or for good when it is turned off.
  const fallback = !input.syncedOnce && !ended && (input.collabDisabled || input.sessionEnded || input.msSinceOpen > CONNECT_GRACE_MS);
  const rest = useQuery({ queryKey: ["page", pageId], queryFn: ({ signal }) => fetchPage(pageId, signal), enabled: fallback, staleTime: 0, gcTime: 0 });

  const [misfit, setMisfit] = useState<"no" | "waiting" | "stuck">("no");
  const onMisfit = useCallback(() => setMisfit((m) => (m === "no" ? "waiting" : m)), []);
  useEffect(() => {
    if (misfit === "no" || !provider) return;
    const look = setInterval(() => pageFits(doc, provider) && setMisfit("no"), FITS_EVERY_MS);
    const stuck = setTimeout(() => setMisfit("stuck"), MISFIT_STUCK_MS);
    return () => {
      clearInterval(look);
      clearTimeout(stuck);
    };
  }, [misfit, doc, provider]);
  const [crashed, setCrashed] = useState(false);

  const live = input.syncedOnce && provider !== null && misfit === "no" && !crashed;
  const editable = live && input.mode === "write" && !input.collabDisabled && !input.sessionEnded && !flags.full && !flags.tooLarge && !flags.schema && !flags.refused && !ended;
  const text = useCallback(() => (input.syncedOnce ? copyAsText(doc, members) : pageText(rest.data?.content ?? null, members)), [input.syncedOnce, doc, members, rest.data]);

  const [editor, setEditor] = useState<Editor | null>(null);
  const [linking, setLinking] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // Export takes what is shown below: the editor, this browser's own copy, or the api's.
  useEffect(() => {
    const read = live
      ? editor && (() => editor.state.doc.toJSON() as Json)
      : input.syncedOnce && provider
        ? () => localContent(doc)
        : rest.data && (() => rest.data.content);
    if (!read) return;
    onExport({
      markdown: (t) => downloadFile(fileName(t, "md"), toMarkdown(t, read(), members), "text/markdown"),
      text: (t) => downloadFile(fileName(t, "txt"), toPlainText(t, read(), members), "text/plain"),
      print: (t) => printPage(t, read(), members),
      preparePrint: (t) => preparePrint(t, read(), members),
    });
    return () => onExport(null);
  }, [live, editor, input.syncedOnce, provider, doc, rest.data, members, onExport]);
  useEffect(() => removePrintCopy, []);
  const toToolbar = useCallback(() => root.current?.querySelector<HTMLElement>('[role="toolbar"] button[tabindex="0"]')?.focus(), []);
  const phone = useMediaQuery("(max-width: 767px)");
  const [focused, setFocused] = useState(false);
  const toolbar = editable && editor ? <FormatToolbar editor={editor} onLink={() => setLinking(true)} /> : null;
  const own = useMemo(() => ({ id: me.id, name: me.name, color: me.avatar_color }), [me.id, me.name, me.avatar_color]);

  return (
    <div
      ref={root}
      data-page-editor={live ? (editable ? "write" : "read") : "fallback"}
      className="flex min-w-0 flex-col gap-3"
      onFocus={() => setFocused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setFocused(false)}
    >
      {/* Below the system bar where the window scrolls; from 1280 px the column scrolls itself. */}
      <div className="sticky top-[var(--sysbar-h,0px)] z-20 -mx-1 flex flex-col gap-2 bg-bg px-1 py-1 max-md:top-0 xl:-top-1">
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          {!phone && toolbar && <div className="-ml-2">{toolbar}</div>}
          <div className={cn("flex min-w-0 flex-1 items-center gap-3", !phone && toolbar ? "justify-end" : "justify-between")}>
            <span className={cn("flex min-w-0 flex-wrap items-center gap-2", !chip?.tone || chip.tone === "muted" ? "-ml-2 md:ml-0" : "")}>
              <EditorStatusChip chip={ended ? null : chip} />
              {input.sessionEnded && !banner && <CopyTextButton text={text} />}
            </span>
            <PageAwareness provider={provider} members={members} myUserId={me.id} />
          </div>
        </div>
        {banner && !ended && <EditorBanner banner={banner} text={text} />}
        {(misfit === "stuck" || crashed) && !banner && !ended && (
          <EditorBanner banner={{ kind: "schema", tone: "warning", text: "Halaman ini berisi sesuatu yang belum dikenal tab ini, jadi hanya bisa dibaca. Muat ulang untuk menyunting lagi." }} text={text} />
        )}
      </div>

      {live ? (
        <EditorBoundary onError={() => setCrashed(true)}>
          {/* Keyed: another connection object needs another editor. */}
          <LivePage key={provider.sessionId} doc={doc} provider={provider} members={members} me={own} editable={editable} onMisfit={onMisfit} onEditor={setEditor} onToolbar={toToolbar} />
        </EditorBoundary>
      ) : input.syncedOnce && provider ? (
        <LocalCopy doc={doc} members={members} />
      ) : rest.data ? (
        <ReadOnly content={rest.data.content} members={members} />
      ) : rest.isError ? (
        rest.error instanceof ApiError && rest.error.status === 404 ? (
          <p role="alert" className="py-8 text-center text-lg font-semibold">
            Halaman tidak ditemukan.
          </p>
        ) : (
          <LoadFailed title="Halaman tidak bisa dibuka." onRetry={() => void rest.refetch()} busy={rest.isFetching} />
        )
      ) : (
        <PageTextSkeleton />
      )}

      {phone && focused && toolbar && <KeyboardBar>{toolbar}</KeyboardBar>}
      {linking && editor && editable && <LinkDialog editor={editor} onClose={() => setLinking(false)} />}
      {ended && <PageEnded ended={ended} members={members} myUserId={me.id} base={base} projectHref={projectHref} text={text} unsaved={input.unsynced} />}
    </div>
  );
}

function ReadOnly({ content, members }: { content: Json | null; members: Map<string, Member> }) {
  const empty = useMemo(() => pageText(content).trim() === "", [content]);
  if (empty) return <p className="text-base text-muted">Halaman ini masih kosong.</p>;
  return (
    <div className="pb-24">
      <PageContent content={content} members={members} />
    </div>
  );
}

function localContent(doc: Y.Doc): Json | null {
  try {
    return yDocToProsemirrorJSON(doc, PAGE_FIELD) as Json;
  } catch {
    return { type: "doc", content: copyAsText(doc).split("\n").map((t) => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] })) };
  }
}

/** This browser's own document, drawn without an editor: it holds what was typed here, the api's copy may not. */
function LocalCopy({ doc, members }: { doc: Y.Doc; members: Map<string, Member> }) {
  const read = useCallback(() => localContent(doc), [doc]);
  const [content, setContent] = useState(read);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        setContent(read());
      }, FITS_EVERY_MS);
    };
    doc.on("update", changed);
    return () => {
      doc.off("update", changed);
      clearTimeout(timer);
    };
  }, [doc, read]);
  return <ReadOnly content={content} members={members} />;
}

/** The phone's format buttons, on top of the on-screen keyboard (or of the system bar, when it shows). */
function KeyboardBar({ children }: { children: React.ReactNode }) {
  const inset = useKeyboardInset();
  return (
    <div data-keyboard-bar="" style={{ bottom: `max(${inset}px, var(--sysbar-h, 0px))` }} className="fixed inset-x-0 z-30 flex justify-center border-t border-border bg-surface px-1 py-0.5 shadow-card">
      {children}
    </div>
  );
}

function PageEnded({ ended, members, myUserId, base, projectHref, text, unsaved }: { ended: PageEnd; members: Map<string, Member>; myUserId: string; base: string; projectHref: string; text: () => string; unsaved: boolean }) {
  const own = ended.kind === "deleted" && !!ended.own;
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!own) return;
    const t = setTimeout(() => setLate(true), OWN_DELETE_MS);
    return () => clearTimeout(t);
  }, [own]);
  if (own && !late) return null;
  if (ended.kind === "revoked") return <AccessRevokedDialog projectHref={projectHref} text={unsaved ? text : null} />;
  const actor = ended.kind === "deleted" ? ended.actorUserId : undefined;
  const by = actor === undefined ? null : actor === myUserId ? "Anda" : (members.get(actor)?.name ?? null);
  return <PageDeletedDialog by={by} trashed={ended.kind === "deleted"} base={base} text={text} />;
}

