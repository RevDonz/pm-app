"use client";

import { X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { focusMain } from "@/lib/focusMain";
import { dismissSnackbar, getSnackbar, SNACKBAR_MS, subscribeSnackbar, type SnackbarEntry } from "@/lib/snackbar";

const noSnackbar = () => null;

/** `[data-column-heading="…"]` for a status id (ids are uuids; quotes and backslashes are escaped all the same). */
function headingSelector(statusId: string): string {
  return `[data-column-heading="${statusId.replace(/["\\]/g, "\\$&")}"]`;
}

/** Focus once a snackbar closes: the column heading, else the fallback, else the main region. */
function returnFocus(e: Pick<SnackbarEntry, "statusId" | "focusFallback">): void {
  const heading = e.statusId ? document.querySelector<HTMLElement>(headingSelector(e.statusId)) : null;
  const target = heading ?? (e.focusFallback ? document.querySelector<HTMLElement>(e.focusFallback) : null);
  if (target) target.focus();
  else focusMain();
}

/**
 * The action snackbar (lib/snackbar.ts): bottom centre, above the phone's
 * system bar (--sysbar-h), 10 s, the clock stopped while it is hovered or
 * focused. Only its text is the live region (role="status", always in the DOM
 * so it is announced); the buttons sit beside it. When it closes with focus
 * inside it, or with focus nowhere (the archived card's panel just closed),
 * focus goes to the heading of the column the action came from (or the
 * fallback, or the main region).
 */
export function Snackbar() {
  const entry = useSyncExternalStore(subscribeSnackbar, getSnackbar, noSnackbar);
  const box = useRef<HTMLDivElement>(null);
  const id = entry?.id ?? null;
  // Hover and focus count for the snackbar they happened on: a dismissed or replaced one leaves nothing paused.
  const [hoverOn, setHoverOn] = useState<number | null>(null);
  const [focusOn, setFocusOn] = useState<number | null>(null);
  // One that replaces a hovered or focused one is under the same pointer or focus: it is paused too.
  // A dismissed one (id null) leaves nothing paused. (Adjusted while rendering, React's "previous value" pattern.)
  const [shownId, setShownId] = useState(id);
  if (shownId !== id) {
    setShownId(id);
    setHoverOn(hoverOn === null || id === null ? null : id);
    const focusInside = typeof document !== "undefined" && !!document.activeElement?.closest?.("[data-snackbar]");
    setFocusOn(focusOn === null || id === null || !focusInside ? null : id);
  }
  const paused = id !== null && (hoverOn === id || focusOn === id);
  // Time left on the shown snackbar's clock.
  const left = useRef(SNACKBAR_MS);

  const close = (e: SnackbarEntry) => {
    const active = document.activeElement;
    const focusHere = !active || active === document.body || !!box.current?.contains(active);
    dismissSnackbar(e.id);
    if (focusHere) returnFocus(e);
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
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(1rem+var(--sysbar-h,0px))] z-[70] flex justify-center px-4 md:bottom-6">
      <div
        ref={box}
        data-snackbar={entry ? "" : undefined}
        onMouseEnter={() => setHoverOn(id)}
        onMouseLeave={() => setHoverOn(null)}
        onFocus={() => setFocusOn(id)}
        onBlur={(ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setFocusOn(null);
        }}
        className={
          entry
            ? "pointer-events-auto flex w-full max-w-md items-center gap-1 rounded-card border border-toast-border bg-toast py-1 pl-4 pr-1 text-sm text-white shadow-card motion-safe:animate-sysbar-in md:w-auto md:min-w-80"
            : "sr-only"
        }
      >
        <p role="status" className="min-w-0 flex-1 py-2 pr-2 font-semibold">
          {entry?.text ?? ""}
        </p>
        {entry?.action && (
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
        {entry && (
          <button
            type="button"
            aria-label="Tutup"
            onClick={() => close(entry)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-white/80 transition-colors duration-150 ease-out hover:bg-white/10 hover:text-white focus-visible:outline-white md:size-9"
          >
            <X aria-hidden className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}
