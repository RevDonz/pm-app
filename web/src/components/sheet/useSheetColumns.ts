"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { normalizeSheetColumns, readSheetColumns, sheetColumnsKey, type SheetColumnId } from "./columns";

const listeners = new Set<() => void>();
/** The choice when this browser stores nothing (private mode, storage full): it lasts as long as the tab. */
const memory = new Map<string, string>();

function read(key: string): string | null {
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, raw: string | null): void {
  memory.delete(key);
  try {
    if (raw === null) localStorage.removeItem(key);
    else localStorage.setItem(key, raw);
  } catch {
    if (raw !== null) memory.set(key, raw);
  }
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  window.addEventListener("storage", cb); // another tab of this browser
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", cb);
  };
}

export interface SheetColumnsChoice {
  columns: SheetColumnId[];
  setColumns(ids: SheetColumnId[]): void;
  /** "Kembalikan bawaan": forgets the choice, so a later change of the defaults applies. */
  reset(): void;
}

/** The user's Tabel columns in this project, kept on this device (G3, R16); the toolbar and the table read the same choice. */
export function useSheetColumns(userId: string, projectId: string): SheetColumnsChoice {
  const key = sheetColumnsKey(userId, projectId);
  const raw = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  );
  const columns = useMemo(() => readSheetColumns(raw), [raw]);
  const setColumns = useCallback((ids: SheetColumnId[]) => write(key, JSON.stringify(normalizeSheetColumns(ids))), [key]);
  const reset = useCallback(() => write(key, null), [key]);
  return { columns, setColumns, reset };
}
