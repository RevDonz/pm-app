"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import type { ReactNode } from "react";
import { keepOpenForSystemBar } from "@/components/ui/Dialog";

/**
 * The page is over for this person: an alertdialog that only its buttons close. Neither Esc nor a click outside
 * does, since behind it there is nothing left to work on, and the text must not go unseen.
 */
export function PageEndDialog({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <RadixDialog.Root open>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
        <RadixDialog.Content
          role="alertdialog"
          data-page-ended=""
          {...(text ? {} : { "aria-describedby": undefined })}
          onEscapeKeyDown={(e) => e.preventDefault()}
          onPointerDownOutside={(e) => {
            keepOpenForSystemBar(e);
            e.preventDefault();
          }}
          onInteractOutside={(e) => e.preventDefault()}
          className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem-var(--sysbar-h,0px))] w-[calc(100vw-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-card border border-border bg-surface p-5 text-text shadow-card max-md:top-[calc(50%-var(--sysbar-h,0px)/2)]"
        >
          <RadixDialog.Title className="text-lg font-semibold">{title}</RadixDialog.Title>
          {text && <RadixDialog.Description className="mt-2 text-base text-muted">{text}</RadixDialog.Description>}
          <div className="mt-4 flex flex-col gap-2">{children}</div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
