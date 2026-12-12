"use client";

import { useRef, type RefObject } from "react";

/**
 * Where focus goes when a dialog without a Radix trigger closes: back to the button that opened it, or, when
 * what the dialog did takes that button away (a row that is gone, an empty state), to the heading of the sheet
 * that is still open, else to the section's.
 */
export function useReturnFocus(heading: RefObject<HTMLElement | null>) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    /** Before opening. */
    openedBy: (el: HTMLElement) => {
      opener.current = el;
    },
    /** Before closing after a change that removes the button. */
    toHeading: () => {
      opener.current = null;
    },
    onCloseAutoFocus: (e: Event) => {
      e.preventDefault();
      const el = opener.current;
      if (el?.isConnected && !(el as HTMLButtonElement).disabled) el.focus();
      else (document.querySelector<HTMLElement>('[role="dialog"] [data-panel-heading]') ?? heading.current)?.focus();
    },
  };
}
