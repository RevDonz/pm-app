"use client";

import { createContext } from "react";
import type { Item } from "@/lib/types";

/** What a chip can do besides opening its task. Absent (phones, an archived project): it is a plain link. */
export interface ChipActions {
  /** A reload is running. */
  locked: boolean;
  /** Tasks whose last move is not answered yet (useDueMover). */
  pending: ReadonlySet<string>;
  /** "Pindah ke tanggal…", "Atur tenggat…" */
  onPickDate: (item: Item) => void;
  /** "Hapus tenggat" */
  onClear: (item: Item) => void;
}

export const ChipActionsContext = createContext<ChipActions | null>(null);
