"use client";

import { useCallback, useRef, useState } from "react";
import type { useItemPatcher } from "@/components/item/useItemPatch";
import { datesOf, datesText, sameDates, type TaskDates } from "@/lib/gantt";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync } from "@/lib/sync/ProjectSync";

/** A snackbar closes onto the timeline's tab stop, not <main>. */
export const GANTT_STOP = '[role="grid"] [data-gantt-bar][tabindex="0"]';
export const changedText = (key: string) => `${key} baru saja diubah orang lain. Perubahan jadwal Anda dibatalkan.`;

const NONE: ReadonlyMap<string, TaskDates> = new Map();

/**
 * The timeline's date changes, by drag or keyboard. `drafts` are the dates on screen that are not in the store:
 * a bar being dragged, a keyboard edit waiting for its 600 ms, or one held back while the task's previous save
 * is still on its way (the server does not put two in order).
 *
 * `commit(id, from, to)` saves only if the task still has the dates the change started from, so a change by
 * someone else in between is never overwritten with old dates.
 */
export function useSchedule({ sync, patch, onSaving, onSaved }: {
  sync: ProjectSync;
  patch: ReturnType<typeof useItemPatcher>;
  /** The new dates are in the store (or, after a failure, the old ones again): the row may have moved. */
  onSaving: (id: string) => void;
  /** Accepted by the server. */
  onSaved: (text: string) => void;
}) {
  const [drafts, setDrafts] = useState(NONE);
  /** Per task with a save on its way: the next one, if there is one. */
  const inFlight = useRef(new Map<string, TaskDates | null>());

  const setDraft = useCallback((id: string, dates: TaskDates | null) => {
    setDrafts((was) => {
      const old = was.get(id);
      if (dates ? old && sameDates(old, dates) : !old) return was;
      const next = new Map(was);
      if (dates) next.set(id, dates);
      else next.delete(id);
      return next;
    });
  }, []);

  const commit = useCallback(
    async (id: string, key: string, from: TaskDates, to: TaskDates) => {
      if (inFlight.current.has(id)) {
        inFlight.current.set(id, to);
        setDraft(id, to);
        return;
      }
      for (let next: TaskDates | null = to; next; ) {
        const dates: TaskDates = next;
        const now = sync.getState().items.get(id);
        if (!now || !sameDates(datesOf(now), from)) {
          setDraft(id, null);
          return showSnackbar({ text: changedText(key), focusFallback: GANTT_STOP });
        }
        if (sameDates(from, dates)) return setDraft(id, null);
        inFlight.current.set(id, null);
        const saving = patch(id, { field: "due_date", body: { ...dates }, optimistic: dates });
        onSaving(id);
        setDraft(id, null);
        const out = await saving;
        next = inFlight.current.get(id) ?? null;
        inFlight.current.delete(id);
        if (!out.ok) {
          onSaving(id);
          setDraft(id, null);
          return showSnackbar({ text: out.message, focusFallback: GANTT_STOP });
        }
        // With another change waiting, only that one is worth hearing.
        if (!next) onSaved(`${key}: ${datesText(dates)}`);
        from = dates;
      }
    },
    [sync, patch, setDraft, onSaving, onSaved],
  );

  /** A change of this task is waiting for its previous save. */
  const held = useCallback((id: string) => !!inFlight.current.get(id), []);

  return { drafts, setDraft, commit, held };
}
