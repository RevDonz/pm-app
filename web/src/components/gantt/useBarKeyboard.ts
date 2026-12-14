"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { datesOf, dragDates, sameDates, type DragMode, type TaskDates } from "@/lib/gantt";
import { showSnackbar } from "@/lib/snackbar";
import type { Item } from "@/lib/types";
import { changedText, GANTT_STOP } from "./useSchedule";

/** How long after the last key the change is sent. */
export const KEY_SAVE_MS = 600;

/** What a key on a bar changes: ←/→ the bar, Shift+←/→ the due date, [ and ] the start date. */
function editOf(e: KeyboardEvent): [DragMode, number] | null {
  // Some layouts type [ and ] with AltGr, which reads as Ctrl+Alt.
  if ((e.key === "[" || e.key === "]") && !e.metaKey && (e.getModifierState("AltGraph") || (!e.ctrlKey && !e.altKey))) return ["start", e.key === "[" ? -1 : 1];
  if (e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") return [e.shiftKey ? "end" : "move", e.key === "ArrowLeft" ? -1 : 1];
  return null;
}

export interface BarKeyboardOptions {
  editable: boolean;
  /** The task as saved, while it has a row. */
  itemOf: (id: string) => Item | undefined;
  /** Its dates on screen that are not in the store yet. */
  drafts: ReadonlyMap<string, TaskDates>;
  setDraft: (id: string, dates: TaskDates | null) => void;
  commit: (id: string, key: string, from: TaskDates, to: TaskDates) => void;
}

/**
 * Changing dates with the keyboard: every key shows at once, one save 600 ms after the last. `flush` sends what
 * is waiting (before the focus moves on, before the panel opens); Esc drops it.
 */
export function useBarKeyboard(options: BarKeyboardOptions) {
  const now = useRef(options);
  useLayoutEffect(() => {
    now.current = options;
  });
  const waiting = useRef<{ id: string; key: string; from: TaskDates; to: TaskDates; timer: ReturnType<typeof setTimeout> } | null>(null);

  const take = useCallback(() => {
    const w = waiting.current;
    if (w) clearTimeout(w.timer);
    waiting.current = null;
    return w;
  }, []);
  const flush = useCallback(() => {
    const w = take();
    if (w) now.current.commit(w.id, w.key, w.from, w.to);
  }, [take]);

  // Someone changed or removed the task meanwhile (or editing ended): never send dates counted from the old ones.
  useEffect(() => {
    const w = waiting.current;
    if (!w) return;
    const it = options.itemOf(w.id);
    if (options.editable && it && sameDates(datesOf(it), w.from)) return;
    take();
    options.setDraft(w.id, null);
    showSnackbar({ text: changedText(w.key), focusFallback: GANTT_STOP });
  });
  useEffect(() => flush, [flush]);

  /** True when the key was a change (or cancelled one). */
  const onKeyDown = useCallback(
    (e: KeyboardEvent, id: string): boolean => {
      const { editable, itemOf, drafts, setDraft } = now.current;
      if (e.key === "Escape" && waiting.current) {
        setDraft(take()!.id, null);
      } else {
        const edit = editable ? editOf(e) : null;
        const it = edit && itemOf(id);
        if (!it) return false;
        if (waiting.current && waiting.current.id !== id) flush();
        const was = take();
        const from = was?.from ?? datesOf(it);
        const to = dragDates(was?.to ?? drafts.get(id) ?? from, ...edit);
        setDraft(id, to);
        waiting.current = { id, key: it.key, from, to, timer: setTimeout(flush, KEY_SAVE_MS) };
      }
      e.preventDefault();
      return true;
    },
    [flush, take],
  );

  return { onKeyDown, flush };
}
