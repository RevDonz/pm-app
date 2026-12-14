"use client";

import { useEffect, useId, useRef, useState } from "react";
import { apiErrorText, newMutationId } from "@/lib/api";
import { patchPage } from "@/lib/pages";
import { showSnackbar } from "@/lib/snackbar";
import { patchPage as pagePatch, type ProjectSync } from "@/lib/sync/ProjectSync";

const TITLE_SAVE_MS = 600;
const MAX_TITLE = 200;
const NO_ANSWER = "server tidak merespons. Coba lagi.";
/** A title is one line of text that wraps on screen: no break is ever part of it. */
const oneLine = (s: string) => s.replace(/(\r\n|[\r\n\u2028\u2029])+/g, " ");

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

  const value = oneLine(draft ?? title);

  return (
    <div>
      {/* The field grows with its text: an unseen copy of it sizes the grid cell they share. */}
      <div data-mirror={value} className="grid text-2xl font-bold after:invisible after:col-start-1 after:row-start-1 after:min-w-0 after:whitespace-pre-wrap after:[overflow-wrap:anywhere] after:content-[attr(data-mirror)_'_']">
        <textarea
          rows={1}
          data-page-title=""
          aria-label="Judul halaman"
          aria-invalid={error !== null || undefined}
          aria-describedby={error ? errorId : undefined}
          value={value}
          maxLength={MAX_TITLE}
          placeholder="Tanpa judul"
          autoComplete="off"
          onFocus={() => {
            saver.current.focused = true;
            setDraft((d) => d ?? title);
          }}
          onChange={(e) => {
            const s = saver.current;
            const el = e.target;
            const next = oneLine(el.value);
            if (next !== el.value) {
              // A pasted or dropped break becomes a space; the caret stays behind what was put in.
              const caret = oneLine(el.value.slice(0, el.selectionStart)).length;
              el.value = next;
              el.setSelectionRange(caret, caret);
            }
            setDraft(next);
            s.wanted = next;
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
          className="col-start-1 row-start-1 w-full min-w-0 resize-none overflow-hidden rounded-control bg-transparent text-text [overflow-wrap:anywhere] placeholder:text-muted"
        />
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-1 text-sm font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
