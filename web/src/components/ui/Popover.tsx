"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "./cn";

const POPOVER_GAP = 4;
const VIEWPORT_MARGIN = 8;
/** Less room than this under the trigger, and more above it: the panel opens upwards. */
const FLIP_BELOW = 320;

type Pos = { left: number; maxHeight: number } & ({ top: number; bottom?: undefined } | { bottom: number; top?: undefined });

export interface PopoverProps {
  /** The Radix trigger's child (a button, asChild). Without it the popover is controlled and placed by `anchorTo`. */
  trigger?: ReactNode;
  /** What the panel is placed under when there is no trigger (a stable function); null keeps the last place. */
  anchorTo?: () => Element | null;
  /** The dialog's accessible name. */
  title: string;
  children: ReactNode;
  className?: string;
  /** Controlled: omit both to let the popover keep its own state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Line the panel's right edge up with the trigger's (a trigger on the right of its row). */
  alignEnd?: boolean;
  /** Called on Esc before the popover closes; `preventDefault()` keeps it open. */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /** When the focus moves in; `preventDefault()` to place it yourself (Radix skips links and takes the panel itself). */
  onOpenAutoFocus?: (event: Event) => void;
  /** Where the focus goes after closing (without a trigger Radix leaves it on <body>). */
  onCloseAutoFocus?: (event: Event) => void;
  /** A press or focus outside, before it closes the popover; `preventDefault()` keeps it open. */
  onInteractOutside?: (event: Event) => void;
  /** Classes of the wrapper the panel is placed under (default inline-flex; "flex" for a full-width row). */
  anchorClassName?: string;
}

/**
 * A non-modal panel under its trigger (Radix Dialog with modal={false}): the
 * focus moves in, Escape or a click outside closes it, the focus returns to the
 * trigger. It is placed with fixed coordinates and kept inside the window, so
 * a trigger near the right edge still shows the whole panel, and one near the
 * bottom opens it upwards.
 */
export function Popover({ trigger, title, children, className, open: openProp, onOpenChange, alignEnd = false, onEscapeKeyDown, anchorClassName = "inline-flex", anchorTo, onOpenAutoFocus, onCloseAutoFocus, onInteractOutside }: PopoverProps) {
  const [own, setOwn] = useState(false);
  const open = openProp ?? own;
  const setOpen = (o: boolean) => {
    if (openProp === undefined) setOwn(o);
    onOpenChange?.(o);
  };
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<Pos | null>(null);
  const place = useCallback(() => {
    const a = (anchorTo ? anchorTo() : anchor.current)?.getBoundingClientRect();
    const p = panel.current;
    if (!a || !p) return;
    const want = alignEnd ? a.right - p.offsetWidth : a.left;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(want, window.innerWidth - p.offsetWidth - VIEWPORT_MARGIN));
    const top = a.bottom + POPOVER_GAP;
    const below = window.innerHeight - top - VIEWPORT_MARGIN;
    const above = a.top - POPOVER_GAP - VIEWPORT_MARGIN;
    // Near the bottom of the window (a section low in the item panel): open upwards, growing away from the trigger.
    if (below < FLIP_BELOW && above > below) setPos({ bottom: window.innerHeight - a.top + POPOVER_GAP, left, maxHeight: above });
    else setPos({ top, left, maxHeight: Math.max(160, below) });
  }, [alignEnd, anchorTo]);
  // The portal mounts the panel a render after the dialog opens: place it once it exists (its width is known then).
  const setPanel = useCallback(
    (el: HTMLDivElement | null) => {
      panel.current = el;
      if (el) place();
    },
    [place],
  );
  useLayoutEffect(() => {
    if (!open) return;
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  return (
    <RadixDialog.Root open={open} onOpenChange={setOpen} modal={false}>
      {trigger && (
        <span ref={anchor} className={anchorClassName}>
          <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
        </span>
      )}
      <RadixDialog.Portal>
        <RadixDialog.Content
          ref={setPanel}
          aria-describedby={undefined}
          onEscapeKeyDown={onEscapeKeyDown}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          onInteractOutside={onInteractOutside}
          style={pos ? { top: pos.top, bottom: pos.bottom, left: pos.left, maxHeight: pos.maxHeight } : { visibility: "hidden", top: 0, left: 0 }}
          className={cn("fixed z-[60] overflow-y-auto overscroll-contain rounded-card border border-border bg-surface p-4 text-text shadow-card", className)}
        >
          <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
