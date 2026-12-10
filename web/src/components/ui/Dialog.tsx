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
  /** "drawer" slides from the left edge (mobile sidebar); "modal" is centred. */
  variant?: "modal" | "drawer";
  /** Hide the visible title (kept for screen readers). */
  hideTitle?: boolean;
  className?: string;
}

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
}: DialogProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-40 bg-overlay transition-opacity duration-200 ease-out" />
        <RadixDialog.Content
          className={cn(
            "fixed z-50 border-border bg-surface text-text shadow-card",
            variant === "drawer"
              ? "inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r"
              : "left-1/2 top-1/2 w-[calc(100vw-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-card border p-5",
            className,
          )}
        >
          <RadixDialog.Title className={hideTitle ? "sr-only" : "pr-8 text-lg font-semibold"}>{title}</RadixDialog.Title>
          {description ? (
            <RadixDialog.Description className="mt-1 text-sm text-muted">{description}</RadixDialog.Description>
          ) : (
            <RadixDialog.Description className="sr-only">{title}</RadixDialog.Description>
          )}
          {children}
          {variant === "modal" && (
            <RadixDialog.Close
              aria-label="Tutup"
              className="absolute right-3 top-3 inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg md:size-9"
            >
              <X aria-hidden className="size-4" />
            </RadixDialog.Close>
          )}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
