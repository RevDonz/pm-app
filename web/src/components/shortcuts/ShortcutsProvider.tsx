"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePalette } from "@/components/palette/PaletteProvider";
import { afterTaskPanelCloses, createShortcutResolver, openTaskPanel, singleKeyShortcutsOn, useSingleKeyShortcuts } from "@/lib/shortcuts";
import { ShortcutsHelp } from "./ShortcutsHelp";

interface ShortcutsApi {
  /** Opens the "?" overlay. */
  openHelp(): void;
}

const ShortcutsContext = createContext<ShortcutsApi | null>(null);

/** The "?" overlay's opener (null outside the signed-in app). */
export function useShortcutsHelp(): ShortcutsApi | null {
  return useContext(ShortcutsContext);
}

const DIALOGS = '[role="dialog"], [role="alertdialog"]';

/** A usable element: in the page, shown and enabled. */
function usable<T extends HTMLElement>(el: T | null | undefined): el is T {
  return !!el && el.isConnected && el.offsetParent !== null && !(el as unknown as HTMLInputElement).disabled;
}

/** The page's search box (the filter bar's, the archive's), when nothing covers it. */
function searchBox(): HTMLInputElement | null {
  if (document.querySelector(DIALOGS)) return null;
  return [...document.querySelectorAll<HTMLInputElement>('main input[type="search"]')].find(usable) ?? null;
}

/** A quick add input of the page (e.g. the Intake page's "Catat permintaan…"), for pages without their own N handler. */
function quickAdd(): HTMLInputElement | null {
  return [...document.querySelectorAll<HTMLInputElement>("input[data-quick-add]")].find(usable) ?? null;
}

/**
 * The single-key shortcuts of spec §5.11 and the "?" overlay. One capture
 * listener reads each key once: the second key of a "G then X" sequence never
 * reaches anyone else. Ctrl+K stays the palette's own listener and Esc every
 * dialog's own, so the off switch never touches them. N is answered by the
 * page's own target first (useNewTaskHotkey: the board picks its column),
 * then by any quick add on the page, then by the palette's "Buat task baru".
 */
export function ShortcutsProvider({ children }: { children: ReactNode }) {
  const palette = usePalette();
  const [helpOpen, setHelpOpen] = useState(false);
  const [enabled] = useSingleKeyShortcuts();

  // The palette lists "Pintasan keyboard (?)" from now on.
  useEffect(() => palette.registerShortcutsHelp(() => setHelpOpen(true)), [palette]);

  useEffect(() => {
    const resolve = createShortcutResolver({ enabled: singleKeyShortcutsOn, panelOpen: () => openTaskPanel() !== null });
    let newTask: KeyboardEvent | null = null;

    const onCapture = (e: KeyboardEvent) => {
      // Synthetic keys (the palette's "Buat task baru" sends an N to the board) are not the user's.
      if (!e.isTrusted) return;
      const action = resolve(e);
      if (!action) return;
      if (action.kind === "new-task") {
        newTask = e;
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      switch (action.kind) {
        case "help":
          setHelpOpen(true);
          return;
        case "search": {
          const box = searchBox();
          if (box) {
            box.focus();
            box.select();
          } else palette.open();
          return;
        }
        case "command":
          palette.run(action.id);
          return;
        case "swallow":
          return;
      }
    };

    const onBubble = (e: KeyboardEvent) => {
      if (e !== newTask) return;
      newTask = null;
      if (e.defaultPrevented) return; // the board or the list took it
      const input = quickAdd();
      if (input) {
        e.preventDefault();
        afterTaskPanelCloses(() => {
          if (usable(input)) input.focus();
          else quickAdd()?.focus();
        });
      } else if (palette.run("new-task")) e.preventDefault();
    };

    window.addEventListener("keydown", onCapture, { capture: true });
    window.addEventListener("keydown", onBubble);
    return () => {
      window.removeEventListener("keydown", onCapture, { capture: true });
      window.removeEventListener("keydown", onBubble);
    };
  }, [palette]);

  const api = useMemo<ShortcutsApi>(() => ({ openHelp: () => setHelpOpen(true) }), []);

  return (
    <ShortcutsContext.Provider value={api}>
      {children}
      <ShortcutsHelp open={helpOpen} onOpenChange={setHelpOpen} enabled={enabled} />
    </ShortcutsContext.Provider>
  );
}
