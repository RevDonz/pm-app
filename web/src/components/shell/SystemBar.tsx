"use client";

import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { isAppOutdated, subscribeAppOutdated } from "@/lib/protocol";
import { getSocketStatus, retryNow, subscribeSocketStatus, type SocketStatus } from "@/lib/sync/socket";
import { RECOVERED_TEXT, SYS_SHORT_TEXT, pickSysMessage, showDelay, sysMessageOn, sysText, type SysMessage } from "@/lib/sysbar";
import { useAppName } from "@/components/brand/AppNameProvider";
import { cn } from "@/components/ui/cn";

// --- the current notice, shared by every reader ----------------------------------
// One tracker for the page, so the bar and the item panel agree on when the
// socket left "open". It runs while something reads it (the bar lives as long
// as the signed-in app) and starts over when the last reader goes.

let tracked: SocketStatus | null = null;
let notOpenSince: number | null = null;
let everOpened = false;
/** A connection notice is up: it stays until the socket is open (offline → reconnecting must not blink off for 1.5 s). */
let connectionShown = false;
let message: SysMessage | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopTracking: (() => void) | null = null;
const listeners = new Set<() => void>();

function recompute() {
  const s = getSocketStatus();
  const now = Date.now();
  if (s !== tracked) {
    tracked = s;
    if (s === "open") {
      everOpened = true;
      notOpenSince = null;
      connectionShown = false;
    } else if (notOpenSince === null) notOpenSince = now;
  }
  message = pickSysMessage({
    status: s,
    notOpenSince: connectionShown ? -Infinity : notOpenSince,
    everOpened,
    outdated: isAppOutdated(),
    now,
  });
  if (message !== null && message !== "outdated") connectionShown = true;

  if (timer) clearTimeout(timer);
  timer = null;
  // Not open but not shown yet: look again when the delay is up.
  if (message === null && s !== "open" && notOpenSince !== null) {
    timer = setTimeout(changed, Math.max(0, notOpenSince + showDelay(s, everOpened) - now));
  }
}

function changed() {
  const prev = message;
  recompute();
  if (message !== prev) listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopTracking) {
    const offSocket = subscribeSocketStatus(changed);
    const offOutdated = subscribeAppOutdated(changed);
    stopTracking = () => {
      offSocket();
      offOutdated();
    };
    recompute();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || !stopTracking) return;
    stopTracking();
    stopTracking = null;
    if (timer) clearTimeout(timer);
    timer = null;
    tracked = null;
    notOpenSince = null;
    everOpened = false;
    connectionShown = false;
    message = null;
  };
}

/** The one system notice to show now (spec §5.1), or null. */
export function useSysMessage(): SysMessage | null {
  return useSyncExternalStore(
    subscribe,
    () => message,
    () => null,
  );
}

/** True after a connection notice went away because the socket is open again (until the next notice). */
export function useRecovered(msg: SysMessage | null): boolean {
  const [prev, setPrev] = useState(msg);
  const [recovered, setRecovered] = useState(false);
  if (msg !== prev) {
    setPrev(msg);
    setRecovered(msg === null && prev !== null && prev !== "outdated");
  }
  return recovered;
}

// --- the bar ---------------------------------------------------------------------

/**
 * Connection and update notices, outside the page flow (spec §5.1): a 24 px
 * strip in main's top padding on desktop, a bar at the bottom of the screen on
 * phones. Publishes its height as `--sysbar-h` on <html> so toasts and side
 * sheets can keep clear of it. Stays clickable over an open dialog.
 */
export function SystemBar() {
  const path = usePathname();
  const appName = useAppName();
  const notice = useSysMessage();
  const msg = sysMessageOn(path, notice);
  // Of the notice itself: opening the page editor hides one, which is no recovery.
  const recovered = useRecovered(notice) && sysMessageOn(path, "reconnecting") !== null;
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const html = document.documentElement;
    const el = ref.current;
    const publish = () => html.style.setProperty("--sysbar-h", `${msg && el ? Math.ceil(el.getBoundingClientRect().height) : 0}px`);
    publish();
    if (!msg || !el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, [msg]);
  useEffect(
    () => () => {
      document.documentElement.style.removeProperty("--sysbar-h");
    },
    [],
  );

  return (
    <>
      <div
        ref={ref}
        data-sysbar
        data-sysbar-message={msg ?? undefined}
        role="status"
        aria-live="polite"
        className={cn(
          "pointer-events-auto fixed z-[55]",
          msg
            ? "inset-x-0 bottom-0 min-h-11 pb-[env(safe-area-inset-bottom)] text-sm shadow-card motion-safe:animate-sysbar-in md:bottom-auto md:left-64 md:right-0 md:top-0 md:h-6 md:min-h-0 md:pb-0 md:text-xs md:shadow-[inset_0_-1px_0_color-mix(in_oklab,currentColor_15%,transparent)]"
            : "size-0 overflow-hidden",
          msg &&
            (msg === "outdated"
              ? // Opaque surface under the translucent info tint: page content scrolls beneath the bar.
                "bg-surface text-accent-text before:absolute before:inset-0 before:bg-accent/15"
              : "bg-warning-bg text-warning-fg"),
        )}
      >
        {msg && (
          <div className="relative flex min-h-11 flex-wrap items-center gap-x-2 px-4 py-1 md:h-full md:min-h-0 md:flex-nowrap md:py-0">
            <p className="min-w-0 flex-1 py-1 font-medium max-md:basis-full md:truncate md:py-0" title={sysText(msg, appName)}>
              {SYS_SHORT_TEXT[msg] ? (
                <>
                  <span className="md:sr-only">{sysText(msg, appName)}</span>
                  <span aria-hidden="true" className="hidden md:inline">
                    {SYS_SHORT_TEXT[msg]}
                  </span>
                </>
              ) : (
                sysText(msg, appName)
              )}
            </p>
            {(msg === "failing" || msg === "outdated") && (
              // Phones: the buttons get their own row under the text, aligned with it (the bar stays two compact rows at 360 px).
              // Both the text and this row are basis-full there: with the text at flex-1 (basis 0) alone, the −12 px margin
              // let both fit on one line and squeezed the text to a few pixels.
              <div data-sysbar-actions className="flex shrink-0 gap-x-1 max-md:-ml-3 max-md:basis-full">
                {msg === "failing" && <BarButton onClick={retryNow}>Coba lagi</BarButton>}
                <BarButton onClick={() => window.location.reload()}>Muat ulang</BarButton>
              </div>
            )}
          </div>
        )}
      </div>
      <p role="status" className="sr-only">
        {recovered ? RECOVERED_TEXT : ""}
      </p>
    </>
  );
}

function BarButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      // 44 px tall on phones, the full 24 px strip on desktop. The focus ring takes the bar's text colour and sits
      // inside the button; `!` because the global :focus-visible rule (globals.css) is unlayered and beats utilities.
      className="inline-flex min-h-11 shrink-0 items-center rounded-control px-3 font-semibold underline underline-offset-2 hover:bg-current/10 focus-visible:outline-2 focus-visible:outline-current! focus-visible:-outline-offset-2! md:h-6 md:min-h-0 md:px-1.5"
    >
      {children}
    </button>
  );
}
