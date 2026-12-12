"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { SHEET_COLUMN, type SheetColumnId } from "./columns";
import { EditorControl } from "./editors";
import type { SheetLookup } from "./SheetRow";
import { editorKind, type CellEdit } from "./useCellEdit";

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CellEditorProps {
  edit: CellEdit;
  lookup: SheetLookup;
  /** Phones: a full-screen sheet "Ubah {Kolom} · {KEY}" instead of a box on the cell. */
  phone: boolean;
  /** The cell's element; null while its row is filtered away. */
  anchor: () => HTMLElement | null;
  /** The table's visible part, without the header, the quick add and the frozen columns the cell is not in. */
  bounds: () => Bounds | null;
  /** Gives the focus back to the grid's tab stop. */
  returnFocus: () => void;
}

/** The one open editor, rendered outside the grid: the cells cut off what overflows them. */
export function CellEditor(props: CellEditorProps) {
  const { edit } = props;
  if (!edit.editing) return props.phone ? <EditSheet {...props} /> : null;
  // Another cell is another editor: its control starts afresh.
  const key = `${edit.editing.itemId} ${edit.editing.col}`;
  return props.phone ? <EditSheet {...props} /> : <EditBox key={key} {...props} />;
}

const titleOf = (edit: CellEdit) => (edit.editing ? `Ubah ${SHEET_COLUMN[edit.editing.col].label} · ${edit.itemKey}` : "Ubah");

function Messages({ edit, errorId, noteId, className }: { edit: CellEdit; errorId: string; noteId: string; className: string }) {
  return (
    <>
      {edit.error && (
        <p id={errorId} role="alert" className={cn("text-xs font-semibold text-danger", className)}>
          {edit.error}
        </p>
      )}
      {/* Always there, so the note is read out when it appears. */}
      <div role="status">
        {edit.remoteNote && (
          <p id={noteId} className={cn("text-xs text-text", className)}>
            {edit.remoteNote}
          </p>
        )}
      </div>
    </>
  );
}

const MARGIN = 8;
/** The narrowest an editor gets: Judul shows a whole title, Estimasi has room for its error from the start, so it does not jump. */
const minWidth = (col: SheetColumnId) => (col === "title" ? 360 : { text: 208, date: 160, choice: 208, list: 264 }[editorKind(col)]);
/** With someone's change under it, or a longer error than Estimasi's. */
const MESSAGE_WIDTH = 256;
const MAX_LIST_HEIGHT = 320;

interface Place {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  height: number;
  maxHeight: number;
  /** The cell is out of sight (scrolled or filtered away): the box says which task it edits. */
  adrift: boolean;
}

function EditBox({ edit, lookup, anchor, bounds }: CellEditorProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const noteId = `${id}-note`;
  const { col } = edit.editing!;
  const kind = editorKind(col);
  const below = kind === "choice" || kind === "list";
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);
  /** Where the cell was last seen, for while its row is filtered away. */
  const last = useRef<DOMRect | null>(null);

  const put = () => {
    const limit = bounds();
    const cell = anchor()?.getBoundingClientRect() ?? null;
    if (cell) last.current = cell;
    const at = cell ?? last.current;
    if (!limit || !at) return;
    const adrift = !cell || cell.bottom <= limit.top + 1 || cell.top >= limit.bottom - 1 || cell.right <= limit.left + 1 || cell.left >= limit.right - 1;
    const wide = edit.remoteNote || (edit.error && col !== "estimate");
    const width = Math.max(minWidth(col), wide ? MESSAGE_WIDTH : 0, Math.min(at.width, limit.right - limit.left));
    const left = Math.max(MARGIN, Math.min(Math.max(at.left, limit.left), Math.min(limit.right, window.innerWidth - MARGIN) - width));
    // Kept on the table's edge while its row is out of sight.
    const rowTop = Math.max(limit.top, Math.min(at.top, limit.bottom - at.height));
    const roomBelow = window.innerHeight - MARGIN - (below ? rowTop + at.height : rowTop);
    const next: Place =
      below && roomBelow < MAX_LIST_HEIGHT && rowTop - MARGIN > roomBelow
        ? { left, width, bottom: window.innerHeight - rowTop, height: at.height, maxHeight: Math.min(MAX_LIST_HEIGHT, rowTop - MARGIN), adrift }
        : { left, width, top: below ? rowTop + at.height : rowTop, height: at.height, maxHeight: below ? Math.min(MAX_LIST_HEIGHT, roomBelow) : roomBelow, adrift };
    setPlace((cur) => (cur && (Object.keys(next) as (keyof Place)[]).every((k) => cur[k] === next[k]) && cur.top === next.top ? cur : next));
  };
  // After every render of the table (a re-sort, a new width) and on every scroll.
  const putNow = useRef(put);
  useLayoutEffect(() => {
    putNow.current = put;
    put();
  });
  useEffect(() => {
    const on = () => putNow.current();
    window.addEventListener("scroll", on, true);
    window.addEventListener("resize", on);
    return () => {
      window.removeEventListener("scroll", on, true);
      window.removeEventListener("resize", on);
    };
  }, []);

  const { leave } = edit;
  useEffect(() => {
    const down = (e: Event) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) leave();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [leave]);

  return createPortal(
    <div
      ref={box}
      role="group"
      aria-label={titleOf(edit)}
      data-sheet-editor={below ? "list" : "cell"}
      // Its letters are text or its own type-ahead.
      data-shortcut-block=""
      aria-busy={edit.busy || undefined}
      onKeyDown={(e) => onEditorKey(e, edit)}
      style={place ? { left: place.left, top: place.top, bottom: place.bottom, width: place.width, maxHeight: place.maxHeight } : { left: 0, top: 0, opacity: 0 }}
      className={cn(
        "fixed z-40 flex flex-col overflow-hidden border border-border bg-surface text-text shadow-card",
        below ? "rounded-card" : "rounded-control ring-2 ring-accent",
        !below && edit.error && "ring-danger",
      )}
    >
      {place?.adrift && (
        <p className="shrink-0 truncate border-b border-border bg-bg px-3 py-1 text-xs font-semibold text-muted">
          {edit.itemKey} · {SHEET_COLUMN[col].label}
        </p>
      )}
      <div className="flex min-h-0 flex-col" style={below ? undefined : { height: place ? place.height - 2 : undefined }}>
        {edit.item && (
          <EditorControl
            edit={edit}
            item={edit.item}
            col={col}
            lookup={lookup}
            label={SHEET_COLUMN[col].label}
            describedBy={[edit.error && errorId, edit.remoteNote && noteId].filter(Boolean).join(" ") || undefined}
            large={false}
          />
        )}
      </div>
      <Messages edit={edit} errorId={errorId} noteId={noteId} className="border-t border-border px-3 py-1.5" />
    </div>,
    document.body,
  );
}

/** Enter saves and goes down, Tab saves and opens the cell beside it, Esc drops the draft. */
function onEditorKey(e: KeyboardEvent, edit: CellEdit) {
  if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape") edit.cancel();
  else if (e.key === "Enter" && !e.shiftKey) {
    if (!e.repeat) void edit.commit("down");
  } else if (e.key === "Tab") {
    if (!e.repeat) void edit.commit(e.shiftKey ? "prev" : "next");
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

/** Phones: the same control in a sheet, saved with "Simpan" (a single choice at once). */
function EditSheet({ edit, lookup, returnFocus }: CellEditorProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const noteId = `${id}-note`;
  const col = edit.editing?.col;
  const choice = !!col && editorKind(col) === "choice";
  return (
    <Dialog
      open={edit.editing !== null}
      onOpenChange={(o) => !o && edit.cancel()}
      onOpenAutoFocus={(e) => e.preventDefault()} // the control takes it
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
      title={titleOf(edit)}
      variant="sheet"
      data-sheet-editor=""
      className="px-4 pt-5 max-md:pb-[max(var(--sysbar-h,0px),env(safe-area-inset-bottom))]"
    >
      {col && edit.item && (
        <>
          <div
            className="-mx-4 mt-4 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto border-t border-border px-4 py-4"
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              void edit.commit("stay");
            }}
          >
            <EditorControl
              edit={edit}
              item={edit.item}
              col={col}
              lookup={lookup}
              label={SHEET_COLUMN[col].label}
              describedBy={[edit.error && errorId, edit.remoteNote && noteId].filter(Boolean).join(" ") || undefined}
              large
            />
            <Messages edit={edit} errorId={errorId} noteId={noteId} className="text-sm" />
          </div>
          {!choice && (
            <div className="-mx-4 flex shrink-0 gap-2 border-t border-border bg-surface px-4 py-3">
              <Button variant="secondary" size="lg" onClick={edit.cancel}>
                Batal
              </Button>
              <Button size="lg" loading={edit.busy} onClick={() => void edit.commit("stay")} className="min-w-0 flex-1">
                Simpan
              </Button>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
