"use client";

import { Columns3 } from "lucide-react";
import type { RefObject } from "react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { Popover } from "@/components/ui/Popover";
import { FIXED_SHEET_COLUMNS, SHEET_COLUMNS } from "./columns";
import type { SheetColumnsChoice } from "./useSheetColumns";

const TITLE = "Tampilkan kolom";

/** One checkbox per column; a tick applies at once. Kode and Judul are always shown. */
function ColumnChecks({ columns, setColumns, large = false }: Pick<SheetColumnsChoice, "columns" | "setColumns"> & { large?: boolean }) {
  return (
    <div role="group" aria-label={TITLE} className="flex flex-col">
      {SHEET_COLUMNS.map((c) => {
        const fixed = FIXED_SHEET_COLUMNS.includes(c.id);
        return (
          <label
            key={c.id}
            className={cn("flex items-center gap-3 rounded-control px-1", fixed ? "cursor-default text-muted" : "cursor-pointer hover:bg-bg", large ? "min-h-11 text-base" : "min-h-8 text-sm")}
          >
            <input
              type="checkbox"
              checked={columns.includes(c.id)}
              disabled={fixed}
              onChange={(e) => setColumns(e.target.checked ? [...columns, c.id] : columns.filter((id) => id !== c.id))}
              className={cn("shrink-0 accent-[var(--accent)]", large ? "size-5" : "size-4")}
            />
            <span className="min-w-0 flex-1">{c.label}</span>
            {fixed && <span className="text-xs">Selalu tampil</span>}
          </label>
        );
      })}
    </div>
  );
}

const RESET = "Kembalikan bawaan";

/** Tabel's toolbar button **Kolom** (spec §5.1, §5.2): the word from 1280 px, the icon alone below. */
export function ColumnsMenu({ columns, setColumns, reset }: SheetColumnsChoice) {
  return (
    <Popover
      title={TITLE}
      alignEnd
      className="w-64"
      trigger={
        <button
          type="button"
          title="Kolom"
          className="inline-flex min-h-9 min-w-9 items-center justify-center gap-1.5 rounded-control border border-border-strong bg-surface text-sm font-semibold text-text transition-colors duration-150 ease-out hover:bg-bg data-[state=open]:border-accent xl:px-3"
        >
          <Columns3 aria-hidden className="size-4" />
          <span className="max-xl:sr-only">Kolom</span>
        </button>
      }
    >
      <p aria-hidden className="mb-1 text-sm font-semibold">
        {TITLE}
      </p>
      <ColumnChecks columns={columns} setColumns={setColumns} />
      <div className="mt-2 border-t border-border pt-3">
        <Button variant="secondary" onClick={reset} className="w-full">
          {RESET}
        </Button>
      </div>
    </Popover>
  );
}

export interface ColumnsSheetProps extends SheetColumnsChoice {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Gets the focus back when the sheet closes (the ⋯ button: the menu item that opened it is gone). */
  returnFocus?: RefObject<HTMLElement | null>;
}

/** Phones: the same choice in a sheet, opened by "Kolom…" in the toolbar's ⋯ menu. */
export function ColumnsSheet({ open, onOpenChange, returnFocus, columns, setColumns, reset }: ColumnsSheetProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={(e) => {
        if (!returnFocus?.current) return;
        e.preventDefault();
        returnFocus.current.focus();
      }}
      title={TITLE}
      variant="sheet"
      className="px-4 pt-5 max-md:pb-[max(var(--sysbar-h,0px),env(safe-area-inset-bottom))]"
    >
      <div className="-mx-4 mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-border px-4 py-2">
        <ColumnChecks columns={columns} setColumns={setColumns} large />
      </div>
      <div className="-mx-4 flex shrink-0 gap-2 border-t border-border bg-surface px-4 py-3">
        <Button variant="secondary" size="lg" onClick={reset}>
          {RESET}
        </Button>
        <Button size="lg" onClick={() => onOpenChange(false)} className="min-w-0 flex-1">
          Selesai
        </Button>
      </div>
    </Dialog>
  );
}
