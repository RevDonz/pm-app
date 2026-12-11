"use client";

import { X } from "lucide-react";
import { useEffect, useReducer } from "react";
import { toastQueue } from "@/lib/toasts";

/**
 * Remote-change toasts (rules in lib/toasts.ts). The live region is always in
 * the DOM so screen readers announce toasts added later. Hover or focus pauses
 * the timers.
 */
export function Toasts() {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => toastQueue.subscribe(rerender), []);

  const items = toastQueue.visible();
  const wait = toastQueue.msUntilNextExpiry();
  useEffect(() => {
    if (wait === null) return;
    const t = setTimeout(rerender, wait + 1);
    return () => clearTimeout(t);
  }, [wait]);

  const empty = items.length === 0;
  useEffect(() => {
    // The toast under the pointer may vanish without a mouseleave.
    if (empty) toastQueue.resume();
  }, [empty]);

  return (
    <div
      aria-live="polite"
      onMouseEnter={() => toastQueue.pause()}
      onMouseLeave={() => toastQueue.resume()}
      onFocus={() => toastQueue.pause()}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) toastQueue.resume();
      }}
      // Above the action snackbar while it is shown (bottom centre) where the two would meet: phones and narrow desktops.
      className="fixed bottom-[calc(1rem+var(--sysbar-h,0px))] right-4 z-[70] md:bottom-4 group-has-[[data-snackbar]]/shell:max-md:bottom-[calc(5rem+var(--sysbar-h,0px))] group-has-[[data-snackbar]]/shell:md:max-lg:bottom-20 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 empty:pointer-events-none"
    >
      {items.map((t) => (
        <div
          key={t.id}
          className="flex items-start gap-2 rounded-card border border-toast-border bg-toast py-2 pl-3 pr-1 text-sm text-white shadow-card"
        >
          <p className="min-w-0 flex-1 py-1">{t.text}</p>
          <button
            type="button"
            aria-label="Tutup notifikasi"
            onClick={() => toastQueue.dismiss(t.id)}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-white/80 hover:bg-white/10 hover:text-white md:size-7"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
