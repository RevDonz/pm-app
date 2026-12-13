"use client";

import {
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
  type ScreenReaderInstructions,
} from "@dnd-kit/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useItemPatcher, type PatchOutcome } from "@/components/item/useItemPatch";
import { moveDuePatch } from "@/lib/calendar";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item } from "@/lib/types";
import { addDays, formatDayMonth, formatWeekdayDayMonth } from "@/lib/wib";

// --- saving

/** A snackbar that closes gives the focus to the month grid's tab stop, not to <main>. */
const GRID_STOP = '[role="grid"] [data-cal-day][tabindex="0"]';
const tell = (text: string) => showSnackbar({ text, focusFallback: GRID_STOP });
const notSaved = (why: string) => tell(`Perubahan tidak tersimpan: ${why}`);

type Dates = { due_date: string | null; start_date?: string | null };

export interface DueMover {
  /**
   * Moves a task's due date (null clears it), its start date along when that would end up after it (G6), in one
   * PATCH computed from the task as it is now. Resolves to null when there was nothing to send: the same date,
   * the task is gone, an archived project, or its last move is not answered yet.
   */
  moveDue: (itemId: string, due: string | null) => Promise<PatchOutcome | null>;
  /** Tasks whose move is not answered yet: the api does not order two PATCHes of one field, so they stay put. */
  pending: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

export function useDueMover(sync: ProjectSync, readOnly: boolean): DueMover {
  const patch = useItemPatcher(sync);
  const busy = useRef(new Set<string>());
  const [pending, setPending] = useState(NONE);

  const save = useCallback(
    async (itemId: string, dates: Dates): Promise<PatchOutcome> => {
      busy.current.add(itemId);
      setPending(new Set(busy.current));
      try {
        return await patch(itemId, { field: "due_date", body: { ...dates }, optimistic: dates });
      } finally {
        busy.current.delete(itemId);
        setPending(busy.current.size ? new Set(busy.current) : NONE);
      }
    },
    [patch],
  );

  const undo = useCallback(
    async (before: Item, sent: Dates) => {
      const it = sync.getState().items.get(before.id);
      if (!it) return tell(`${before.key} sudah dihapus atau diarsipkan, jadi tidak diurungkan.`);
      if (it.due_date !== sent.due_date || it.start_date !== sent.start_date || busy.current.has(it.id)) return tell(`Tanggal ${before.key} sudah diubah lagi, jadi tidak diurungkan.`);
      const out = await save(it.id, { due_date: before.due_date, start_date: before.start_date });
      if (!out.ok) notSaved(out.message);
    },
    [save, sync],
  );

  const moveDue = useCallback(
    async (itemId: string, due: string | null): Promise<PatchOutcome | null> => {
      const it = sync.getState().items.get(itemId);
      if (!it || readOnly || busy.current.has(itemId) || it.due_date === due) return null;
      const { body, shiftedStart } = moveDuePatch(it, due);
      const out = await save(itemId, body);
      if (!out.ok) notSaved(out.message);
      else if (shiftedStart)
        // Only now: an undo sent before the answer would race the save it undoes.
        showSnackbar({
          text: `Tanggal mulai ${it.key} ikut dipindah ke ${formatDayMonth(shiftedStart)} supaya durasinya tetap.`,
          action: { label: "Urungkan", run: () => void undo(it, body) },
          focusFallback: GRID_STOP,
        });
      return out;
    },
    [readOnly, save, sync, undo],
  );
  return useMemo(() => ({ moveDue, pending }), [moveDue, pending]);
}

// --- dragging

/** The droppable of the tray, and of its button while it is closed; a day's is its date. */
export const TRAY = "tray";
export const TRAY_BUTTON = "tray-button";
const isTray = (id: string | number) => id === TRAY || id === TRAY_BUTTON;

/** Where a chip is picked up: the same task can be in its day and in that day's popover at once. */
export type ChipPlace = "cell" | "list" | "tray";
export const chipDragId = (place: ChipPlace, itemId: string) => `${place}:${itemId}`;
const split = (id: string | number): [ChipPlace, string] => {
  const s = String(id);
  const at = s.indexOf(":");
  return [s.slice(0, at) as ChipPlace, s.slice(at + 1)];
};

const SCREEN_READER_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    "Untuk memindahkan tenggat task, tekan spasi. Lalu pakai tombol panah untuk memilih hari, spasi untuk menjatuhkan, atau Escape untuk membatalkan. Tekan Enter untuk membuka detail.",
};

/** The pointer is on a day or on the tray, or nowhere (a drop there cancels). The keyboard puts the chip's corner inside its target. */
export const collide: CollisionDetection = (args) => {
  if (args.pointerCoordinates) return pointerWithin(args);
  const { left, top } = args.collisionRect;
  return args.droppableContainers.flatMap((c) => {
    const r = args.droppableRects.get(c.id);
    return r && left + 1 >= r.left && left + 1 <= r.right && top + 1 >= r.top && top + 1 <= r.bottom ? [{ id: c.id, data: { droppableContainer: c, value: 1 } }] : [];
  });
};

const STEP: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
const isSunday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() === 0;

/** A lifted chip under the arrows: a day at a time; right of Sunday is the tray, and left of it the Sunday beside it. */
const nextPlace: KeyboardCoordinateGetter = (event, { currentCoordinates: at, context }) => {
  const step = STEP[event.code];
  if (step === undefined) return undefined;
  event.preventDefault();
  const rect = (id: string | number) => context.droppableRects.get(id);
  const ids = context.droppableContainers.getEnabled().map((c) => String(c.id));
  const tray = ids.find(isTray);
  const here = context.over ? String(context.over.id) : null;
  let next: string | undefined;
  if (here === null || isTray(here)) {
    if (event.code !== "ArrowLeft" && here !== null) return undefined;
    const far = (id: string) => Math.abs((rect(id)?.top ?? Infinity) - at.y);
    next = ids.filter((id) => !isTray(id) && isSunday(id)).sort((a, b) => far(a) - far(b))[0];
  } else if (event.code === "ArrowRight" && tray && isSunday(here)) next = tray;
  else next = ids.find((id) => id === addDays(here, step));
  const r = next && rect(next);
  if (!next || !r) return undefined;
  return { x: r.left + 6, y: next === TRAY ? Math.min(Math.max(at.y, r.top + 6), r.bottom - 24) : r.top + 6 };
};

// Module constants, like the board's: new sensor options would give every chip new listeners.
const MOUSE = { activationConstraint: { distance: 6 } };
/** The day's popover lies over other days: a chip from it has to travel this far before a drop means a day. */
const LIST_TRAVEL = 24;
const TOUCH = { activationConstraint: { delay: 250, tolerance: 8 } };
const KEYBOARD = { coordinateGetter: nextPlace, scrollBehavior: "auto" as const, keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] } };

/** dnd-kit has no "cancel" to call; all its sensors cancel when the window is resized. */
const cancelDrag = () => window.dispatchEvent(new Event("resize"));

export interface Dragged {
  /** As it was when it was picked up (it may be gone meanwhile). */
  item: Item;
  place: ChipPlace;
}

export interface CalendarDndOptions {
  /** The filtered tasks on screen. */
  items: ReadonlyMap<string, Item>;
  /** A reload is running, or the project was archived: nothing can be moved. */
  locked: boolean;
  moveDue: DueMover["moveDue"];
  /** A drop changed the due date (already on screen): place the focus. */
  onMoved: (itemId: string, due: string | null) => void;
}

/**
 * Dragging a chip to another day or to the tray (spec §5.3): the sensors, what is announced, and what a drop
 * means. A drop on the day the chip was picked up from is a change of mind, also when someone else moved the
 * task meanwhile: it never writes the old date back.
 */
export function useCalendarDnd({ items, locked, moveDue, onMoved }: CalendarDndOptions) {
  const sensors = useSensors(
    // The mouse from 6 px on, so a click still opens the task; a finger after 250 ms, so the page still scrolls.
    useSensor(MouseSensor, MOUSE),
    useSensor(TouchSensor, TOUCH),
    useSensor(KeyboardSensor, KEYBOARD),
  );
  const [dragged, setDragged] = useState<Dragged | null>(null);
  // The same, readable at once (a drop may come before the next render); `node`: what a finger is on.
  const cur = useRef<(Dragged & { node: Node | null }) | null>(null);
  const lost = useRef(false);
  /** How the last drag ended: dnd-kit announces the end after its handler, when the task has already moved. */
  const ended = useRef<{ key: string; due: string | null | undefined } | null>(null);

  /** The due date a drop on `over` gives, or undefined when it changes nothing. */
  const target = useCallback(
    (over: { id: string | number } | null): string | null | undefined => {
      const d = cur.current;
      if (!d || !over || locked) return undefined;
      const due = isTray(over.id) ? null : String(over.id);
      const now = items.get(d.item.id);
      return !now || due === d.item.due_date || due === now.due_date ? undefined : due;
    },
    [items, locked],
  );

  const finish = () => {
    cur.current = null;
    setDragged(null);
  };
  function onDragStart({ active, activatorEvent }: DragStartEvent) {
    const [place, id] = split(active.id);
    const item = items.get(id);
    if (!item) return;
    lost.current = false;
    ended.current = null;
    cur.current = { item, place, node: activatorEvent.type.startsWith("touch") && activatorEvent.target instanceof Node ? activatorEvent.target : null };
    setDragged({ item, place });
  }
  function onDragEnd({ over, delta }: DragEndEvent) {
    const d = cur.current;
    const unmoved = d?.place === "list" && delta && Math.hypot(delta.x, delta.y) < LIST_TRAVEL;
    const due = unmoved ? undefined : target(over);
    if (d) ended.current = { key: d.item.key, due };
    finish();
    if (!d || due === undefined) return;
    void moveDue(d.item.id, due);
    onMoved(d.item.id, due);
  }
  function onDragCancel() {
    const d = cur.current;
    if (d) ended.current = { key: d.item.key, due: undefined };
    finish();
    if (d && lost.current) tell(`Pemindahan ${d.item.key} dibatalkan karena task ini baru saja berubah.`);
  }

  // Deleted, archived or filtered away under the pointer, or a reload began: the drag ends here. A finger's
  // touch events stop with the element it began on, so a chip that moved to another day ends it too.
  const gone = dragged !== null && (locked || !items.has(dragged.item.id));
  useEffect(() => {
    const node = cur.current?.node;
    if (!cur.current || !(gone || (node && !node.isConnected))) return;
    if (lost.current) return;
    lost.current = true;
    cancelDrag();
  });
  // Another window in front, or the system took the pointer: no mouseup will come.
  const on = dragged !== null;
  useEffect(() => {
    if (!on) return;
    window.addEventListener("blur", cancelDrag);
    window.addEventListener("pointercancel", onPointerCancel);
    return () => {
      window.removeEventListener("blur", cancelDrag);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [on]);

  const announcements = useMemo<Announcements>(() => {
    const key = (id: string | number) => items.get(split(id)[1])?.key ?? cur.current?.item.key ?? ended.current?.key ?? "task";
    const cancelled = (id: string | number) => `Pemindahan ${key(id)} dibatalkan.`;
    return {
      onDragStart: ({ active }) => {
        const it = items.get(split(active.id)[1]);
        return it && `Mengangkat ${it.key} ${it.title}.`;
      },
      onDragOver: ({ active, over }) => (over ? `${key(active.id)} di ${isTray(over.id) ? "baki Tanpa tenggat" : formatWeekdayDayMonth(String(over.id))}.` : undefined),
      onDragEnd: ({ active, over }) => {
        const due = ended.current ? ended.current.due : target(over);
        if (due === undefined) return cancelled(active.id);
        return due === null ? `Tenggat ${key(active.id)} dihapus.` : `Tenggat ${key(active.id)} dipindah ke ${formatWeekdayDayMonth(due)}.`;
      },
      onDragCancel: ({ active }) => cancelled(active.id),
    };
  }, [items, target]);

  return { sensors, dragged, announcements, screenReaderInstructions: SCREEN_READER_INSTRUCTIONS, onDragStart, onDragEnd, onDragCancel };
}

/** A finger's own pointercancel comes as soon as its touch scrolls or drags; only a mouse or pen is lost by it. */
const onPointerCancel = (e: PointerEvent) => {
  if (e.pointerType !== "touch") cancelDrag();
};

export type CalendarDnd = ReturnType<typeof useCalendarDnd>;
