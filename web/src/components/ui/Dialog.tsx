"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  /** "drawer" slides from the left edge (mobile sidebar); "modal" is centred; "sheet" is a right side panel (full screen below 768px). */
  variant?: "modal" | "drawer" | "sheet";
  /** Hide the visible title (kept for screen readers). */
  hideTitle?: boolean;
  className?: string;
  /** Called on Esc before the dialog closes; `preventDefault()` keeps it open (e.g. Esc belongs to an open menu or a draft). */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /** Called when focus would return to the trigger; with no trigger (URL-driven panels) the caller restores it. */
  onCloseAutoFocus?: (event: Event) => void;
  /** Called when focus moves into the dialog; `preventDefault()` to place it yourself. */
  onOpenAutoFocus?: (event: Event) => void;
  /** false: a click beside the dialog does nothing (a secret shown once); Esc and × still ask to close. */
  closeOnOutside?: boolean;
  /** false: no × (a confirmation whose own buttons say what closing means). */
  closeButton?: boolean;
  /** data-* attributes for the dialog element itself (e.g. data-item-panel, which keyboard shortcuts look for). */
  [dataAttribute: `data-${string}`]: string | boolean | undefined;
}

/**
 * A click on the system bar (components/shell/SystemBar.tsx, which stays above
 * dialogs) or on the action snackbar is not a click "outside": it must not
 * close a panel or raise its unsaved-draft prompt.
 */
export function keepOpenForSystemBar(event: Event) {
  // The action snackbar too (components/ui/Snackbar): its Tutup or Urungkan is not a click on the page behind.
  // It is judged after the click, when the button may already have left the closed snackbar: it carries its own mark.
  if (event.target instanceof Element && event.target.closest("[data-sysbar], [data-snackbar], [data-snackbar-part]")) event.preventDefault();
}

/** The task sheet's width (full on phones), shared with what is centred in it (the action snackbar). */
export const SHEET_WIDTH = "w-full md:w-[min(640px,50vw)] md:min-w-[26rem]";

/** Radix dialog: focus trap, Esc to close, focus returns to the trigger. */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  variant = "modal",
  hideTitle = false,
  className,
  onEscapeKeyDown,
  onCloseAutoFocus,
  onOpenAutoFocus,
  closeOnOutside = true,
  closeButton = true,
  ...data
}: DialogProps) {
  const outside = closeOnOutside ? keepOpenForSystemBar : (e: Event) => e.preventDefault();
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-overlay transition-opacity duration-200 ease-out" />
        <RadixDialog.Content
          {...data}
          onEscapeKeyDown={onEscapeKeyDown}
          onCloseAutoFocus={onCloseAutoFocus}
          onOpenAutoFocus={onOpenAutoFocus}
          onPointerDownOutside={outside}
          onInteractOutside={outside}
          className={cn(
            "fixed z-50 border-border bg-surface text-text shadow-card",
            variant === "drawer"
              ? // Phones only (md:hidden in AppShell): keep the footer clear of the bottom system bar (--sysbar-h, 0px when hidden).
                "inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r max-md:pb-[var(--sysbar-h,0px)]"
              : variant === "sheet"
                ? cn("inset-y-0 right-0 flex flex-col border-l md:top-[var(--sysbar-h,0px)]", SHEET_WIDTH)
                : // Phones: centred in the space above the bottom system bar, and scrolling rather than running under it.
                  "left-1/2 top-1/2 w-[calc(100vw-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-card border p-5 max-md:top-[calc(50%-var(--sysbar-h,0px)/2)] max-md:max-h-[calc(100dvh-2rem-var(--sysbar-h,0px))] max-md:overflow-y-auto",
            className,
          )}
        >
          <RadixDialog.Title className={hideTitle ? "sr-only" : "pr-8 text-lg font-semibold max-md:pr-10"}>{title}</RadixDialog.Title>
          {description ? (
            <RadixDialog.Description className="mt-1 pr-8 text-sm text-muted max-md:pr-10">{description}</RadixDialog.Description>
          ) : (
            <RadixDialog.Description className="sr-only">{title}</RadixDialog.Description>
          )}
          {children}
          {variant !== "drawer" && closeButton && (
            <RadixDialog.Close
              aria-label="Tutup"
              // Opaque: on a phone sheet the content scrolls under it at full width.
              className="absolute right-3 top-3 z-10 inline-flex size-11 items-center justify-center rounded-control bg-surface text-muted hover:bg-bg max-md:rounded-full max-md:shadow-card md:size-9"
            >
              <X aria-hidden className="size-4" />
            </RadixDialog.Close>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
