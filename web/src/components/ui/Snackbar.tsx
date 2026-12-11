"use client";

import { X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { dismissSnackbar, getSnackbar, SNACKBAR_MS, subscribeSnackbar, type SnackbarEntry } from "@/lib/snackbar";

const noSnackbar = () => null;

/** `[data-column-heading="…"]` for a status id (ids are uuids; quotes and backslashes are escaped all the same). */
function headingSelector(statusId: string): string {
  return `[data-column-heading="${statusId.replace(/["\\]/g, "\\$&")}"]`;
}

/**
 * The action snackbar (lib/snackbar.ts): bottom centre, above the phone's
 * system bar (--sysbar-h), 10 s, the clock stopped while it is hovered or
 * focused. The live region (role="status") is always in the DOM so its text is
 * announced. When it closes with focus inside it, or with focus nowhere (the
 * archived card's panel just closed), focus goes to the heading of the column
 * the action came from.
 */
export function Snackbar() {
  const entry = useSyncExternalStore(subscribeSnackbar, getSnackbar, noSnackbar);
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const paused = hover || focus;
  // Time left on the shown snackbar's clock.
  const left = useRef(SNACKBAR_MS);
  const id = entry?.id ?? null;

  const close = (e: SnackbarEntry) => {
    const active = document.activeElement;
    const focusHere = !active || active === document.body || !!box.current?.contains(active);
    dismissSnackbar(e.id);
    // The box under the pointer (or holding focus) goes away without a mouseleave/blur.
    setHover(false);
    setFocus(false);
    if (focusHere && e.statusId) document.querySelector<HTMLElement>(headingSelector(e.statusId))?.focus();
  };
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });

  // A new snackbar starts a full clock.
  useEffect(() => {
    left.current = SNACKBAR_MS;
  }, [id]);
  useEffect(() => {
    const e = getSnackbar();
    if (id === null || paused || !e || e.id !== id) return;
    const start = Date.now();
    const t = setTimeout(() => closeRef.current(e), Math.max(0, left.current));
    return () => {
      clearTimeout(t);
      left.current -= Date.now() - start;
    };
  }, [id, paused]);

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-[calc(1rem+var(--sysbar-h,0px))] z-[70] flex justify-center px-4 md:bottom-6"
    >
      {entry && (
        <div
          ref={box}
          data-snackbar
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setFocus(true)}
          onBlur={(ev) => {
            if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setFocus(false);
          }}
          className="pointer-events-auto flex w-full max-w-md items-center gap-1 rounded-card border border-toast-border bg-toast py-1 pl-4 pr-1 text-sm text-white shadow-card motion-safe:animate-sysbar-in md:w-auto md:min-w-80"
        >
          <p className="min-w-0 flex-1 py-2 pr-2 font-semibold">{entry.text}</p>
          {entry.action && (
            <button
              type="button"
              onClick={() => {
                entry.action!.run();
                close(entry);
              }}
              className="inline-flex min-h-11 shrink-0 items-center rounded-control px-3 font-bold text-white underline decoration-white/50 underline-offset-4 transition-colors duration-150 ease-out hover:bg-white/10 hover:decoration-white focus-visible:outline-white md:min-h-9"
            >
              {entry.action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="Tutup"
            onClick={() => close(entry)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-white/80 transition-colors duration-150 ease-out hover:bg-white/10 hover:text-white focus-visible:outline-white md:size-9"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
      )}
    </div>
  );
}
