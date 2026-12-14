"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isTempItem } from "@/components/board/useCreateItem";
import type { MoveItem } from "@/components/board/useMoveItem";
import { workflowDialogFor } from "@/components/item/dropInterceptor";
import { ESTIMATE_ERROR, parseEstimate } from "@/components/item/EstimateField";
import { DATES_ERROR } from "@/components/item/Fields";
import type { ItemPatch, useItemPatcher } from "@/components/item/useItemPatch";
import { RESYNC_MESSAGE } from "@/lib/api";
import { parseDueInput, validateTitle } from "@/lib/itemFields";
import { itemReadOnly } from "@/lib/readOnly";
import { showSnackbar } from "@/lib/snackbar";
import type { ProjectSync, SyncState } from "@/lib/sync/ProjectSync";
import type { Item, ItemType, Priority } from "@/lib/types";
import { formatWeekdayDayMonth } from "@/lib/wib";
import { SHEET_COLUMN, type SheetColumnId } from "./columns";

export interface EditedCell {
  itemId: string;
  col: SheetColumnId;
}

/** Where the focus goes after a commit; "none": wherever the user put it (a click elsewhere). */
export type CommitThen = "down" | "next" | "prev" | "stay" | "none";

/** A multi-select's draft: what the user ticked and unticked, laid over the live value when it is saved. */
export interface ListDraft {
  add: string[];
  remove: string[];
}
/** A date input's draft; `bad`: half typed, which the input itself reports as empty. */
export interface DateDraft {
  text: string;
  bad: boolean;
}

/** What each column's editor is. Title and estimate: text; status, priority, type and cycle: one of a list ("" = none). */
export type EditorKind = "text" | "date" | "choice" | "list";
const KIND: Partial<Record<SheetColumnId, EditorKind>> = {
  title: "text",
  estimate: "text",
  start: "date",
  due: "date",
  status: "choice",
  priority: "choice",
  type: "choice",
  cycle: "choice",
  assignees: "list",
  labels: "list",
  modules: "list",
};
export const editorKind = (col: SheetColumnId): EditorKind => KIND[col] ?? "text";

const LIST_FIELD = { assignees: "assignee_ids", labels: "label_ids", modules: "module_ids" } as const;
type ListColumn = keyof typeof LIST_FIELD;
const isListColumn = (col: SheetColumnId): col is ListColumn => col in LIST_FIELD;

const DATE_INCOMPLETE = "Tanggal belum lengkap.";
/** What the user can do about someone else's change of the field under edit: the phone sheet has Batal, or just its close button, instead of Esc. */
function noteText(who: string, col: SheetColumnId, phone: boolean): string {
  const start = `${who} baru saja mengubah isian ini.`;
  const kind = editorKind(col);
  if (kind === "list") return `${start} Pilihan Anda akan digabung dengan perubahannya.`;
  if (!phone) return `${start} Simpan untuk menimpanya, atau Esc untuk memakai nilai baru.`;
  if (kind === "choice") return `${start} Pilih untuk menimpanya, atau tutup untuk memakai nilai baru.`;
  return `${start} Simpan untuk menimpanya, atau Batal untuk memakai nilai baru.`;
}

/** The snackbar closes onto the grid's tab stop, not <main>. */
const GRID_STOP = '[role="grid"] [data-sheet-cell][tabindex="0"]';

const notSaved = (why: string) => showSnackbar({ text: `Perubahan tidak tersimpan: ${why}`, focusFallback: GRID_STOP });

/** The ids a multi-select shows and saves: the live ones with the user's ticks on top. */
export function withListDraft(live: readonly string[], d: ListDraft): string[] {
  const kept = live.filter((id) => !d.remove.includes(id));
  return [...kept, ...d.add.filter((id) => !kept.includes(id))];
}

/** The live ids of a multi-select column. A module the store no longer knows is left out: the api would refuse it. */
export function listValue(it: Item, col: ListColumn, st: Pick<SyncState, "modules">): string[] {
  const ids = it[LIST_FIELD[col]] ?? [];
  return col === "modules" ? ids.filter((id) => st.modules.has(id)) : ids;
}

/** A cell's value as text: to tell whether someone changed it, and which choice is the saved one. */
export function valueOf(it: Item, col: SheetColumnId): string {
  if (isListColumn(col)) return [...(it[LIST_FIELD[col]] ?? [])].sort().join(" ");
  switch (col) {
    case "title":
      return it.title;
    case "status":
      return it.status_id;
    case "priority":
      return it.priority;
    case "type":
      return it.type;
    case "start":
      return it.start_date ?? "";
    case "due":
      return it.due_date?.slice(0, 10) ?? "";
    case "estimate":
      return String(it.estimate_points ?? "");
    case "cycle":
      return it.cycle_id ?? "";
    default:
      return "";
  }
}

function firstDraft(it: Item, col: SheetColumnId): unknown {
  switch (editorKind(col)) {
    case "list":
      return { add: [], remove: [] } satisfies ListDraft;
    case "date":
      return { text: valueOf(it, col), bad: false } satisfies DateDraft;
    default:
      return valueOf(it, col);
  }
}

/** Saves that wait for each other: one field's, and both dates of a task, which the api checks against each other. */
const laneOf = (itemId: string, col: SheetColumnId) => `${itemId} ${col === "start" ? "due" : col}`;

type Write = { error: string } | { patch: ItemPatch | null } | { statusId: string };

/** What saving `draft` sends, built from the store as it is now: only the edited field, nothing when it is unchanged. */
function writeOf(it: Item, col: SheetColumnId, draft: unknown, st: SyncState): Write {
  if (isListColumn(col)) {
    const d = draft as ListDraft;
    const live = listValue(it, col, st);
    const next = withListDraft(live, d);
    if (next.length === live.length && next.every((id) => live.includes(id))) return { patch: null };
    const key = LIST_FIELD[col];
    return { patch: { field: col, body: { [key]: next }, optimistic: { [key]: next } } };
  }
  const same = (value: string) => value === valueOf(it, col);
  switch (col) {
    case "title": {
      const check = validateTitle(draft as string);
      if (!check.ok) return { error: check.error };
      return { patch: same(check.value) ? null : { field: "title", body: { title: check.value }, optimistic: { title: check.value } } };
    }
    case "estimate": {
      const raw = (draft as string).trim();
      const n = raw === "" ? null : parseEstimate(raw);
      if (raw !== "" && n === null) return { error: ESTIMATE_ERROR };
      return { patch: n === (it.estimate_points ?? null) ? null : { field: "estimate_points", body: { estimate_points: n }, optimistic: { estimate_points: n } } };
    }
    case "start":
    case "due": {
      const d = draft as DateDraft;
      const date = d.bad ? null : parseDueInput(d.text);
      if (!date?.ok) return { error: DATE_INCOMPLETE };
      if (same(date.value ?? "")) return { patch: null };
      const start = col === "start" ? date.value : it.start_date;
      const due = col === "due" ? date.value : it.due_date?.slice(0, 10);
      if (start && due && start > due) return { error: DATES_ERROR };
      const key = col === "start" ? "start_date" : "due_date";
      return { patch: { field: key, body: { [key]: date.value }, optimistic: { [key]: date.value } } };
    }
    case "status":
      return same(draft as string) ? { patch: null } : { statusId: draft as string };
    case "priority":
      return { patch: same(draft as string) ? null : { field: "priority", body: { priority: draft }, optimistic: { priority: draft as Priority } } };
    case "type":
      return { patch: same(draft as string) ? null : { field: "type", body: { type: draft }, optimistic: { type: draft as ItemType } } };
    case "cycle": {
      const id = (draft as string) || null;
      return { patch: same(draft as string) ? null : { field: "cycle", body: { cycle_id: id }, optimistic: { cycle_id: id } } };
    }
    default:
      return { patch: null };
  }
}

/** What the live region says once a save was accepted (plan R17). */
function savedText(it: Item, col: SheetColumnId, patch: ItemPatch | null): string {
  const { label } = SHEET_COLUMN[col];
  if (patch && (col === "start" || col === "due")) {
    const date = Object.values(patch.body)[0] as string | null;
    return date ? `${label} ${it.key} dipindah ke ${formatWeekdayDayMonth(date)}.` : `${label} ${it.key} dikosongkan.`;
  }
  return `${label} ${it.key} disimpan.`;
}

interface Open extends EditedCell {
  /** Each opening has its own number: a save that waited must not act on a later one of the same cell. */
  session: number;
  /** Its code and title stay known when the task is gone. */
  itemKey: string;
  draft: unknown;
  /** The user changed the draft. An untouched one follows the live value and is never sent. */
  touched: boolean;
  /** The value last seen in the store. */
  seen: string;
  /** Who changed the field since the user did. */
  changedBy: string | null;
  error: string | null;
  /** Waits for an earlier save (laneOf). */
  busy: boolean;
  /** The user clicked elsewhere while it waited: the focus stays there. */
  left: boolean;
}

export interface CellEditOptions {
  sync: ProjectSync;
  patch: ReturnType<typeof useItemPatcher>;
  move: MoveItem;
  /** The project is archived. */
  readOnly: boolean;
  /** The editor shows in the phone sheet, which has buttons instead of keys. */
  phone: boolean;
  /** The editor just closed: place the focus, or open the next editor. Runs before the save is sent (the rows are still in the order on screen). */
  onClose: (cell: EditedCell, then: CommitThen) => void;
  /** A status move is over, saved or not: its workflow dialog, if any, gives the focus back to nobody. */
  onMoved: () => void;
}

export interface CellEdit {
  editing: EditedCell | null;
  /** The live task under edit, also when a filter hides its row. */
  item: Item | undefined;
  itemKey: string;
  draft: unknown;
  /** "{Budi} baru saja mengubah isian ini. …" */
  remoteNote: string | null;
  error: string | null;
  busy: boolean;
  /** The last saved change, for the live region. */
  announcement: string;
  /** True when the cell can be edited; an editor already open is saved first. */
  open(itemId: string, col: SheetColumnId): boolean;
  setDraft(v: unknown): void;
  commit(then: CommitThen): Promise<void>;
  cancel(): void;
  /** A click elsewhere: what was typed or ticked is saved, a merely highlighted choice is not. */
  leave(): void;
}

/**
 * The Tabel's one open cell editor (spec §5.2): its draft, the checks, the save and what others change
 * meanwhile. Saves go through useItemPatcher, a status through useMoveItem and its workflow dialogs. The
 * draft belongs to the task, not to the row: a re-sort, a filter or scrolling never touches it.
 */
export function useCellEdit({ sync, patch, move, readOnly, phone, onClose, onMoved }: CellEditOptions): CellEdit {
  const [shown, setShown] = useState<Open | null>(null);
  // The same, readable at once: a click sets the draft and saves it in one go.
  const cur = useRef<Open | null>(null);
  const set = useCallback((o: Open | null) => {
    cur.current = o;
    setShown(o);
  }, []);
  const [announcement, setAnnouncement] = useState("");
  // The same sentence twice would not be read again: nudge it.
  const announce = useCallback((text: string) => setAnnouncement((prev) => (prev === text ? `${text} ` : text)), []);

  const itemId = shown?.itemId;
  const item = useSyncExternalStore(sync.subscribe, () => (itemId ? sync.getState().items.get(itemId) : undefined));

  const latest = useRef({ patch, move, readOnly, onClose, onMoved });
  useLayoutEffect(() => {
    latest.current = { patch, move, readOnly, onClose, onMoved };
  });
  /** Saves not answered yet, per lane (laneOf): the api does not order two PATCHes of one field, and a second move is refused. */
  const saving = useRef(new Map<string, Promise<unknown>>());
  /** The status move on its way goes through the awaiting dialog, which shows its own error. */
  const dialogTells = useRef(false);
  const sessions = useRef(0);

  const close = useCallback(
    (then: CommitThen) => {
      const o = cur.current;
      if (!o) return;
      set(null);
      latest.current.onClose({ itemId: o.itemId, col: o.col }, then);
    },
    [set],
  );

  /** Sends `w`; nothing here touches the editor, which is closed (or gone with the page). */
  const send = useCallback(
    (it: Item, col: SheetColumnId, w: Exclude<Write, { error: string }>) => {
      const key = laneOf(it.id, col);
      const track = (save: Promise<void>) => {
        const done = save.finally(() => {
          if (saving.current.get(key) === done) saving.current.delete(key);
        });
        saving.current.set(key, done);
      };
      if ("statusId" in w) {
        const st = sync.getState();
        const to = st.statuses.find((s) => s.id === w.statusId);
        dialogTells.current = !!to && workflowDialogFor(it, to, st.statuses.find((s) => s.id === it.status_id)?.category) === "awaiting";
        track(
          latest.current.move.move(it.id, w.statusId, null).then(() => {
            const now = sync.getState().items.get(it.id);
            if (now && now.status_id !== it.status_id) announce(savedText(it, col, null));
            latest.current.onMoved();
          }),
        );
        return;
      }
      if (!w.patch) return;
      const { patch: body } = w;
      track(
        latest.current.patch(it.id, body).then((out) => {
          if (out.ok) announce(savedText(it, col, body));
          else notSaved(out.message);
        }),
      );
    },
    [sync, announce],
  );

  const commit = useCallback(
    async (then: CommitThen) => {
      const o = cur.current;
      if (!o || o.busy) return;
      if (!o.touched) return close(then);
      const earlier = saving.current.get(laneOf(o.itemId, o.col));
      if (earlier) {
        set({ ...o, busy: true, left: false });
        await earlier;
        const now = cur.current as Open | null;
        // Esc meanwhile (the same cell may be open again), or the task went away.
        if (!now || now.session !== o.session) return;
        if (now.left) then = "none";
        set({ ...now, busy: false });
      }
      const st = sync.getState();
      const it = st.items.get(o.itemId);
      if (!it) return; // the effect below closes it
      const w = writeOf(it, o.col, cur.current!.draft, st);
      if ("error" in w) return set({ ...cur.current!, error: w.error });
      const nothing = "patch" in w && !w.patch;
      if (!nothing && st.resyncing) return set({ ...cur.current!, error: RESYNC_MESSAGE });
      let go = then;
      if ("statusId" in w && (then === "next" || then === "prev")) {
        const to = st.statuses.find((s) => s.id === w.statusId);
        if (to && workflowDialogFor(it, to, st.statuses.find((s) => s.id === it.status_id)?.category)) go = "stay";
      }
      close(go);
      // The focus is back on a cell first: a workflow dialog returns it there.
      if ("statusId" in w) await null;
      send(it, o.col, w);
    },
    [close, send, set, sync],
  );

  const cancel = useCallback(() => close("stay"), [close]);

  const leave = useCallback(() => {
    const o = cur.current;
    if (!o) return;
    if (o.busy) set({ ...o, left: true }); // already on its way
    else if (!o.touched || editorKind(o.col) === "choice") close("none");
    else void commit("none");
  }, [close, commit, set]);

  const open = useCallback(
    (id: string, col: SheetColumnId): boolean => {
      if (cur.current) leave();
      if (cur.current) return false; // it has something to fix first, or waits
      const it = sync.getState().items.get(id);
      if (!it || !SHEET_COLUMN[col].editable || isTempItem(it) || itemReadOnly(it, latest.current.readOnly)) return false;
      set({
        itemId: id,
        col,
        session: ++sessions.current,
        itemKey: it.key,
        draft: firstDraft(it, col),
        touched: false,
        seen: valueOf(it, col),
        changedBy: null,
        error: null,
        busy: false,
        left: false,
      });
      return true;
    },
    [leave, set, sync],
  );

  const setDraft = useCallback(
    (draft: unknown) => {
      const o = cur.current;
      if (o && !o.busy) set({ ...o, draft, touched: true, error: null });
    },
    [set],
  );

  // The task left the board, or the project was archived: nothing to save to. Said when something was typed.
  const gone = shown !== null && (item === undefined || readOnly);
  useLayoutEffect(() => {
    const o = cur.current;
    if (!gone || !o) return;
    if (o.touched && editorKind(o.col) !== "choice") notSaved(readOnly ? "proyek ini sudah diarsipkan." : `${o.itemKey} sudah dihapus atau diarsipkan.`);
    close(o.left ? "none" : "stay");
  }, [gone, readOnly, close]);

  // Who changed the task last, as the events say it (null: a reload, nobody in particular).
  const changedBy = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!itemId) return;
    changedBy.current = undefined;
    return sync.onApplied((e) => {
      if (e === null) changedBy.current = null;
      else if (e.type === "item.updated" && e.entity_id === itemId) changedBy.current = e.actor_user_id;
    });
  }, [sync, itemId]);
  // With every change of the task, also one of another field: the name is for this change only.
  useLayoutEffect(() => {
    const by = changedBy.current;
    changedBy.current = undefined;
    const o = cur.current;
    if (!o || !item) return;
    const value = valueOf(item, o.col);
    if (value === o.seen) return;
    if (!o.touched) return set({ ...o, seen: value, draft: firstDraft(item, o.col) });
    // No event behind it: this tab's own earlier save was undone.
    if (by === undefined) return set({ ...o, seen: value });
    const who = by === sync.myUserId ? "Anda (di tab lain)" : (sync.getState().members.find((m) => m.id === by)?.name ?? "Seseorang");
    set({ ...o, seen: value, changedBy: who });
  }, [item, set, sync]);

  // A failed status move (useMoveItem keeps the message for the board's alert).
  const { error: moveError, clearError } = move;
  useEffect(() => {
    if (moveError === null) return;
    if (!dialogTells.current) notSaved(moveError);
    clearError();
  }, [moveError, clearError]);

  // Leaving Tabel (another layout, another page) with something typed: saved like a click elsewhere, if it can be.
  useEffect(
    () => () => {
      const o = cur.current;
      // A choice only when Enter was pressed and it still waits; that wait ends here.
      if (!o || !o.touched || (editorKind(o.col) === "choice" && !o.busy)) return;
      cur.current = null;
      const save = () => {
        const st = sync.getState();
        const it = st.items.get(o.itemId);
        if (!it) return;
        const w = writeOf(it, o.col, o.draft, st);
        if ("error" in w) notSaved(w.error);
        else send(it, o.col, w);
      };
      const earlier = saving.current.get(laneOf(o.itemId, o.col));
      if (earlier) void earlier.then(save);
      else save();
    },
    [sync, send],
  );

  return useMemo(
    () => ({
      editing: shown && { itemId: shown.itemId, col: shown.col },
      item,
      itemKey: shown?.itemKey ?? "",
      draft: shown?.draft,
      remoteNote: shown?.changedBy ? noteText(shown.changedBy, shown.col, phone) : null,
      error: shown?.error ?? null,
      busy: shown?.busy ?? false,
      announcement,
      open,
      setDraft,
      commit,
      cancel,
      leave,
    }),
    [shown, item, phone, announcement, open, setDraft, commit, cancel, leave],
  );
}
