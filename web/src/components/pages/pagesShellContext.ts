"use client";

import { createContext, useContext } from "react";
import type { PageMeta } from "@/lib/types";

/** What PagesShell offers to the screen beside the list (an open page, the trash). */
export interface PagesShellValue {
  /**
   * Opens "Hapus halaman …?" for a page: the same dialog, request, focus and snackbar as Hapus in the list.
   * `focusBack`: a CSS selector that gets the focus after Batal (default: the ⋯ of the page's row).
   */
  askDelete: (page: PageMeta, focusBack?: string) => void;
}

export const PagesShellContext = createContext<PagesShellValue | null>(null);

export function usePagesShell(): PagesShellValue {
  const v = useContext(PagesShellContext);
  if (!v) throw new Error("usePagesShell outside PagesShell");
  return v;
}
