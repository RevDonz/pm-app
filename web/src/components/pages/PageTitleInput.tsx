"use client";

import { useEffect, useId, useRef, useState } from "react";
import { apiErrorText, newMutationId } from "@/lib/api";
import { patchPage } from "@/lib/pages";
import { showSnackbar } from "@/lib/snackbar";
import { patchPage as pagePatch, type ProjectSync } from "@/lib/sync/ProjectSync";

const TITLE_SAVE_MS = 600;
const MAX_TITLE = 200;
const NO_ANSWER = "server tidak merespons. Coba lagi.";

/**
 * The page's title, saved 600 ms after the last letter. What is typed here is never replaced by somebody else's
 * title: while the field has the focus, or holds a draft that is not saved, it shows the draft; the store's
 * title otherwise. Leaving the page (or the tab) sends a title that is still waiting.
 */
export function PageTitleInput({ pageId, title, sync, onEnter }: { pageId: string; title: string; sync: ProjectSync; onEnter: () => void }) {
  /** null: the field follows the store. */
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const saver = useRef({ wanted: null as string | null, busy: false, timer: undefined as ReturnType<typeof setTimeout> | undefined, focused: false, alive: true });

  // One request at a time, so that the last title typed is also the last one the api gets.
  const save = useRef(async () => {});
  useEffect(() => {
    save.current = async () => {
      const s = saver.current;
      clearTimeout(s.timer);
      if (s.busy || s.wanted === null) return;
      const value = s.wanted;
      s.busy = true;
      const cmid = newMutationId();
      sync.applyOptimistic(cmid, pagePatch(pageId, { title: value }));
      let failed: string | null = null;
      try {
        sync.confirm(cmid, { page: await patchPage(pageId, { title: value }, cmid) });
      } catch (err) {
        sync.rollback(cmid);
        failed = `Judul tidak tersimpan: ${apiErrorText(err, NO_ANSWER)}`;
      }
      s.busy = false;
      const more = s.wanted !== value;
      if (!failed && !more) s.wanted = null;
      if (s.alive) {
        setError(failed);
        if (s.wanted === null && !s.focused) setDraft(null);
      } else if (failed && !more) showSnackbar({ text: failed });
      if (more) void save.current(); // typed on meanwhile
    };
  }, [pageId, sync]);

  useEffect(() => {
    const s = saver.current;
    s.alive = true;
    const now = () => void save.current();
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (s.wanted === null) return;
      now();
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("pagehide", now);
    window.addEventListener("online", now);
    return () => {
      s.alive = false;
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("pagehide", now);
      window.removeEventListener("online", now);
      now();
    };
  }, []);

  return (
    <div>
      <input
        data-page-title=""
        aria-label="Judul halaman"
        aria-invalid={error !== null || undefined}
        aria-describedby={error ? errorId : undefined}
        value={draft ?? title}
        maxLength={MAX_TITLE}
        placeholder="Tanpa judul"
        autoComplete="off"
        onFocus={() => {
          saver.current.focused = true;
          setDraft((d) => d ?? title);
        }}
        onChange={(e) => {
          const s = saver.current;
          setDraft(e.target.value);
          s.wanted = e.target.value;
          clearTimeout(s.timer);
          s.timer = setTimeout(() => void save.current(), TITLE_SAVE_MS);
        }}
        onBlur={() => {
          const s = saver.current;
          s.focused = false;
          if (s.wanted === null) setDraft(null);
          else void save.current();
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== "Enter") return;
          e.preventDefault();
          void save.current();
          onEnter();
        }}
        className="w-full min-w-0 rounded-control bg-transparent text-2xl font-bold text-text placeholder:text-muted"
      />
      {error && (
        <p id={errorId} role="alert" className="mt-1 text-sm font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
