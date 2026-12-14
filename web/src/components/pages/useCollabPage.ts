"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import type { CollabInput, EditorFlags } from "@/lib/collab";
import { deletedHere } from "@/lib/pages";
import { openProject } from "@/lib/sync/socket";
import { pageSession, type KeptText, type PageEnd } from "./collabSession";
import type { PageProvider } from "./pageProvider";

export interface CollabPage {
  doc: Y.Doc;
  /** null until the first token has come, and with collab turned off. */
  provider: PageProvider | null;
  /** For chipFor and bannerFor (lib/collab.ts). */
  input: CollabInput;
  flags: EditorFlags;
  ended: PageEnd | null;
}

export interface UseCollabPage {
  pageId: string;
  projectId: string;
  myUserId: string;
  onUnsent?: (stuck: boolean) => void;
  onLost?: (kept: KeptText) => () => void;
}

/**
 * The open page: its document, its connection and what is known about both (collabSession.ts). It renders again
 * when one of those changes, not when somebody types. `onUnsent`: the screen has gone with text that the server
 * does not have yet; the tab keeps it and sends it when it can (`stuck`: it cannot). `onLost`: it has stopped
 * trying, the text is only here (SessionUse).
 */
export function useCollabPage({ pageId, projectId, myUserId, onUnsent, onLost }: UseCollabPage): CollabPage {
  const session = useMemo(() => pageSession(pageId, myUserId), [pageId, myUserId]);
  const { input, ended, provider } = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  // Only `session` decides about connecting and leaving, whatever the caller passes.
  const tell = useRef({ onUnsent, onLost });
  useEffect(() => {
    tell.current = { onUnsent, onLost };
  }, [onUnsent, onLost]);
  useEffect(() => session.retain({ onUnsent: (stuck) => tell.current.onUnsent?.(stuck), onLost: (kept) => tell.current.onLost?.(kept) ?? (() => {}), deletedHere }), [session]);

  // What the project's own event log says about the page; collab may say it too, earlier or later or not at all.
  useEffect(() => {
    const sync = openProject(projectId, myUserId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const s = sync.getState();
      if (s.status === "forbidden") return session.accessLost();
      // Not in a fresh list and no event about it: deleted while this tab was away.
      if (s.status === "ready" && !s.resyncing && s.project && s.fase3 && !s.pages.has(pageId)) void session.pageMissing();
    };
    const offState = sync.subscribe(() => {
      if (sync.getState().status === "forbidden") session.accessLost();
    });
    const offEvents = sync.onApplied((e) => {
      if (e === null) return void (timer = setTimeout(check)); // the new snapshot is published after this call
      if (e.type === "page.deleted" && e.entity_id === pageId) session.pageDeleted(e.actor_user_id ?? undefined, deletedHere(e.client_mutation_id));
    });
    check();
    return () => {
      clearTimeout(timer);
      offState();
      offEvents();
    };
  }, [session, projectId, myUserId, pageId]);

  return useMemo(() => ({ doc: session.doc, provider, input, flags: input.flags, ended }), [session, provider, input, ended]);
}
