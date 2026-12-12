"use client";

import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePalette } from "@/components/palette/PaletteProvider";
import {
  afterTaskPanelCloses,
  cancelAfterTaskPanelCloses,
  createShortcutResolver,
  openTaskPanel,
  pageQuickAdd,
  singleKeyShortcutsOn,
  useSingleKeyShortcuts,
} from "@/lib/shortcuts";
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

/**
 * The single-key shortcuts of spec §5.11 and the "?" overlay. One capture
 * listener reads each key once: the second key of a "G then X" sequence never
 * reaches anyone else. Ctrl+K stays the palette's own listener and Esc every
 * dialog's own, so the off switch never touches them; only the overlay's Esc is
 * taken here, as Radix makes it the top layer one render after it shows (until
 * then Esc would close the task panel under it). N is answered by the
 * page's own target first (useNewTaskHotkey: the board picks its column),
 * then by the page's quick add (the Intake page's "Catat permintaan…"), then
 * by the palette's "Buat task baru" (cycle and module pages: to the board).
 * An open task sheet closes first, through its own close flow.
 */
export function ShortcutsProvider({ children }: { children: ReactNode }) {
  const palette = usePalette();
  const [helpOpen, setHelpOpen] = useState(false);
  // True from the key that opens the overlay, before it is on screen.
  const helpNow = useRef(false);
  useEffect(() => {
    helpNow.current = helpOpen;
  }, [helpOpen]);
  const openHelp = useCallback(() => {
    helpNow.current = true;
    setHelpOpen(true);
  }, []);
  const [enabled] = useSingleKeyShortcuts();
  const pathname = usePathname();

  // A panel close still waiting (draft prompt) belongs to the page it started on.
  useEffect(() => cancelAfterTaskPanelCloses, [pathname]);

  // The palette lists "Pintasan keyboard (?)" from now on.
  useEffect(() => palette.registerShortcutsHelp(openHelp), [palette, openHelp]);

  useEffect(() => {
    const resolve = createShortcutResolver({ enabled: singleKeyShortcutsOn, panelOpen: () => openTaskPanel() !== null });
    let newTask: KeyboardEvent | null = null;

    const onCapture = (e: KeyboardEvent) => {
      // Synthetic keys (the palette's "Buat task baru" sends an N to the board) are not the user's.
      if (!e.isTrusted) return;
      // The palette over the overlay (Ctrl+K) is on top: its own Esc.
      if (e.key === "Escape" && helpNow.current && !palette.isOpen()) {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        helpNow.current = false;
        setHelpOpen(false);
        return;
      }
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
          openHelp();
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
      // Nothing to create here (an archived project: no quick add, no "Buat task baru"): the open panel stays.
      if (!pageQuickAdd() && !palette.offers("new-task")) return;
      e.preventDefault();
      afterTaskPanelCloses(() => {
        const input = pageQuickAdd();
        if (input) input.focus();
        else palette.run("new-task");
      });
    };

    window.addEventListener("keydown", onCapture, { capture: true });
    window.addEventListener("keydown", onBubble);
    return () => {
      window.removeEventListener("keydown", onCapture, { capture: true });
      window.removeEventListener("keydown", onBubble);
    };
  }, [palette, openHelp]);

  const api = useMemo<ShortcutsApi>(() => ({ openHelp }), [openHelp]);

  return (
    <ShortcutsContext.Provider value={api}>
      {children}
      <ShortcutsHelp open={helpOpen} onOpenChange={setHelpOpen} enabled={enabled} />
    </ShortcutsContext.Provider>
  );
}
