"use client";

import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/components/ui/cn";
import { SHEET_WIDTH } from "@/components/ui/Dialog";
import { focusMain } from "@/lib/focusMain";
import { dismissSnackbar, getSnackbar, getSnackbarHost, registerSnackbarHost, SNACKBAR_MS, subscribeSnackbar, type SnackbarEntry } from "@/lib/snackbar";

const noSnackbar = () => null;
const noHost = () => null;

// Bottom offsets of a toast (this snackbar, the palette's Notice): above the phone's system bar, and inside a
// task sheet above its sticky intake action bar. The second set sits a snackbar's height higher, for a Notice
// shown while a snackbar is up (they would cover each other otherwise).
const BOTTOM =
  "bottom-[calc(1rem+var(--sysbar-h,0px))] md:bottom-6 [[data-item-panel]:has([data-intake-bar=bottom])_&]:bottom-[calc(5.25rem+var(--sysbar-h,0px))] md:[[data-item-panel]:has([data-intake-bar=bottom])_&]:bottom-[4.75rem]";
const BOTTOM_ABOVE_SNACKBAR =
  "bottom-[calc(5rem+var(--sysbar-h,0px))] md:bottom-[5.5rem] [[data-item-panel]:has([data-intake-bar=bottom])_&]:bottom-[calc(9.25rem+var(--sysbar-h,0px))] md:[[data-item-panel]:has([data-intake-bar=bottom])_&]:bottom-[8.25rem]";

/** The bottom offset classes of a toast; `aboveSnackbar`: one stacked over a shown snackbar. */
export function toastBottom(aboveSnackbar: boolean): string {
  return aboveSnackbar ? BOTTOM_ABOVE_SNACKBAR : BOTTOM;
}

/**
 * Put inside a modal task sheet (ItemPanel): while it is mounted the snackbar
 * renders here, so it is announced (the modal hides the rest of the page from
 * screen readers) and a click on it is a click inside the sheet.
 * `place`: the bottom offset and width classes of a sheet that is not a task sheet (its own width and footer).
 */
export function SnackbarHost({ place }: { place?: string } = {}) {
  const ref = useRef<HTMLDivElement>(null);
  // Before paint: a snackbar shown in the same commit as the sheet already lands in it.
  useLayoutEffect(() => registerSnackbarHost(ref.current!), []);
  return <div ref={ref} data-snackbar-host="" data-snackbar-place={place} />;
}

/** `[data-column-heading="…"]` for a status id (ids are uuids; quotes and backslashes are escaped all the same). */
function headingSelector(statusId: string): string {
  return `[data-column-heading="${statusId.replace(/["\\]/g, "\\$&")}"]`;
}

/**
 * Focus once a snackbar closes: the column heading, else the fallback, else the main region. Inside a
 * task sheet (`host`) the page behind the modal is out of reach: the open panel's heading instead.
 */
function returnFocus(e: Pick<SnackbarEntry, "statusId" | "focusFallback">, host: HTMLElement | null): void {
  const panelHeading = host?.closest('[role="dialog"]')?.querySelector<HTMLElement>("[data-panel-heading], [data-sheet-heading]");
  if (panelHeading) return panelHeading.focus();
  const heading = e.statusId ? document.querySelector<HTMLElement>(headingSelector(e.statusId)) : null;
  const target = heading ?? (e.focusFallback ? document.querySelector<HTMLElement>(e.focusFallback) : null);
  if (target) target.focus();
  else focusMain();
}

/**
 * The action snackbar (lib/snackbar.ts): bottom centre, above the phone's
 * system bar (--sysbar-h), 10 s, the clock stopped while it is hovered or
 * focused (a sticky one has no clock and no close button). Only its text is the live region (role="status", always in the DOM
 * so it is announced); the buttons sit beside it. When it closes with focus
 * inside it, or with focus nowhere (the archived card's panel just closed),
 * focus goes to the heading of the column the action came from (or the
 * fallback, or the main region). While a task sheet is open it renders inside
 * the sheet (SnackbarHost), lifted above the sheet's intake action bar.
 */
export function Snackbar() {
  const entry = useSyncExternalStore(subscribeSnackbar, getSnackbar, noSnackbar);
  const host = useSyncExternalStore(subscribeSnackbar, getSnackbarHost, noHost);
  // A live region announces changes, not its first content: after a move (into a sheet or back) the empty
  // region is on screen for a frame first, and the text follows.
  const [liveIn, setLiveIn] = useState<HTMLElement | null>(host);
  useEffect(() => {
    const f = requestAnimationFrame(() => setLiveIn(host));
    return () => cancelAnimationFrame(f);
  }, [host]);
  const shown = liveIn === host ? entry : null;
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
  // After the commit, focus is where it really is: a focused Urungkan that went with the replaced snackbar
  // (or a box that moved into or out of a sheet) leaves focus nowhere, and the new clock must run.
  useEffect(() => {
    if (id === null) return;
    const inside = !!box.current?.contains(document.activeElement);
    setFocusOn((cur) => (inside ? id : cur === id ? null : cur));
  }, [id, host]);
  // A move gives the box a new element: the pointer is no longer known to be over it.
  const [hoverHost, setHoverHost] = useState(host);
  if (hoverHost !== host) {
    setHoverHost(host);
    setHoverOn(null);
  }
  const paused = id !== null && (hoverOn === id || focusOn === id);
  // Time left on the shown snackbar's clock.
  const left = useRef(SNACKBAR_MS);

  const close = (e: SnackbarEntry) => {
    const active = document.activeElement;
    const focusHere = !active || active === document.body || !!box.current?.contains(active);
    dismissSnackbar(e.id);
    if (focusHere) returnFocus(e, host);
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
    if (id === null || paused || !e || e.id !== id || e.sticky) return;
    const start = Date.now();
    const t = setTimeout(() => closeRef.current(e), Math.max(0, left.current));
    return () => {
      clearTimeout(t);
      left.current -= Date.now() - start;
    };
  }, [id, paused]);

  const view = (
    <div
      className={cn(
        "pointer-events-none fixed z-[70] flex justify-center px-4",
        // In a task sheet: centred in it (the sheet's own width), above its sticky intake action bar (toastBottom).
        host ? cn("right-0", host.dataset.snackbarPlace ?? cn(toastBottom(false), SHEET_WIDTH)) : cn("inset-x-0", toastBottom(false)),
      )}
    >
      <div
        ref={box}
        data-snackbar={shown ? "" : undefined}
        onMouseEnter={() => setHoverOn(id)}
        onMouseLeave={() => setHoverOn(null)}
        onFocus={() => setFocusOn(id)}
        onBlur={(ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setFocusOn(null);
        }}
        className={
          shown
            ? "pointer-events-auto flex w-full max-w-md items-center gap-1 rounded-card border border-toast-border bg-toast py-1 pl-4 pr-1 text-sm text-white shadow-card motion-safe:animate-sysbar-in md:w-auto md:min-w-80"
            : "sr-only"
        }
      >
        <p role="status" className="min-w-0 flex-1 py-2 pr-2 font-semibold">
          {shown?.text ?? ""}
        </p>
        {shown?.action && (
          <button
            type="button"
            // Kept on the button itself: Radix judges a click "outside" a dialog only after it, when the
            // closed snackbar's button is already out of the page (Dialog keepOpenForSystemBar).
            data-snackbar-part=""
            onClick={() => {
              shown.action!.run();
              close(shown);
            }}
            className="inline-flex min-h-11 shrink-0 items-center rounded-control px-3 font-bold text-white underline decoration-white/50 underline-offset-4 transition-colors duration-150 ease-out hover:bg-white/10 hover:decoration-white focus-visible:outline-white md:min-h-9"
          >
            {shown.action.label}
          </button>
        )}
        {shown && !shown.sticky && (
          <button
            type="button"
            aria-label="Tutup"
            data-snackbar-part=""
            onClick={() => close(shown)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-white/80 transition-colors duration-150 ease-out hover:bg-white/10 hover:text-white focus-visible:outline-white md:size-9"
          >
            <X aria-hidden className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
  return host ? createPortal(view, host) : view;
}
