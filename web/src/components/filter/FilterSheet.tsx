"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal, Search, SlidersHorizontal } from "lucide-react";
import { Fragment, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { activeFilterCount, filterChips, isFilterActive, removeChip, type FilterSpecV1, type FilterUpdate } from "@/lib/filter";
import { formatNumber } from "@/lib/number";
import type { Label, Member } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/components/ui/cn";
import { useChipLookup, useFilterOptions, useSearchDraft, type FilterSources } from "./FilterBar";
import { ALL_FIELDS, FieldStack, FilterChips, usePendingFilters, V1_FIELDS } from "./FilterFields";

type Filters = FilterSpecV1["filters"];

export interface FilterSheetProps extends FilterSources {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The filter in the URL. */
  filters: Filters;
  /** Writes a change to the latest filter written (the URL, and so `filters`, can lag behind it). */
  write: (change: (latest: Filters) => Filters) => void;
  /** Hapus filter: every field, the search text included. */
  clear: () => void;
  members: Member[];
  labels: Label[];
  meId: string;
  /** Tasks that match, for "Lihat N task". */
  shown: number;
  /** What the rows are: "task" (default) or "permintaan" (Intake). */
  noun?: string;
  /** Gets the focus back when the sheet closes (the "Filter" button: the sheet has no Radix trigger). */
  returnFocus?: RefObject<HTMLElement | null>;
  /** The api speaks protocol 3: the Fase 2 fields show. */
  fase2?: boolean;
  /** The sheet's first row: "Tampilan: Semua task ▾" (spec §5.9). */
  views?: ReactNode;
}

/**
 * The phone's filter fields in the Dialog's `sheet` variant (spec §5.7; the
 * `drawer` belongs to navigation). Every tick applies at once, so the board
 * behind it is already filtered; the footer stays at the bottom of the sheet,
 * above the system bar (--sysbar-h) when that is up.
 */
export function FilterSheet({
  open,
  onOpenChange,
  filters,
  write,
  clear,
  members,
  labels,
  meId,
  shown,
  noun = "task",
  returnFocus,
  fase2 = false,
  statuses,
  cycles,
  modules,
  today,
  views,
}: FilterSheetProps) {
  const sources = { statuses, cycles, modules, today };
  const options = useFilterOptions(members, labels, meId, { ...sources, wrap: true });
  const lookup = useChipLookup(members, labels, sources);
  // The URL answers a write a moment later (a transition): until it shows what was ticked, the boxes show
  // the ticks, so a box never flips back for a frame and a second quick tick builds on the first. An
  // outside change (Hapus filter) ends that at once.
  const { shown: f, change, reset } = usePendingFilters(filters, write);
  const active = isFilterActive({ v: 1, filters: f });
  // Ids that no longer exist have no box to untick, and status categories (from a link or a saved view) have
  // no field: both show as chips at the top, where they can be removed.
  const chips = filterChips({ v: 1, filters: f }, lookup);
  const deleted = chips.filter((c) => c.deleted);
  const categories = chips.filter((c) => c.field === "categories");
  const show = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) reset();
        onOpenChange(o);
      }}
      onCloseAutoFocus={(e) => {
        if (!returnFocus?.current) return;
        e.preventDefault();
        returnFocus.current.focus();
      }}
      title="Filter"
      variant="sheet"
      // Above the system bar when it is up, else above the home indicator (the larger of the two, not their sum).
      // env(safe-area-inset-bottom) is 0 unless the viewport meta has viewport-fit=cover (reverted in 0f5be8b):
      // keep it, it only matters if cover is enabled again.
      className="px-4 pt-5 max-md:pb-[max(var(--sysbar-h,0px),env(safe-area-inset-bottom))]"
    >
      <div className="-mx-4 mt-4 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain border-t border-border px-4 py-4">
        {views}
        {deleted.length > 0 && (
          <div>
            <p className="mb-1.5 text-sm font-semibold text-muted">Filter yang tidak berlaku lagi</p>
            <FilterChips chips={deleted} onRemove={(c) => change((latest) => removeChip(latest, c))} large label="Filter yang tidak berlaku lagi" />
          </div>
        )}
        {categories.length > 0 && (
          <div>
            <p className="mb-1.5 text-sm font-semibold text-muted">Kategori status</p>
            <FilterChips chips={categories} onRemove={(c) => change((latest) => removeChip(latest, c))} large label="Kategori status" />
          </div>
        )}
        <FieldStack fields={fase2 ? ALL_FIELDS : V1_FIELDS} options={options} filters={f} change={change} large className="flex flex-col gap-5" />
      </div>
      <div data-testid="filter-sheet-footer" className="-mx-4 flex shrink-0 gap-2 border-t border-border bg-surface px-4 py-3">
        <Button
          variant="secondary"
          size="lg"
          disabled={!active}
          onClick={() => {
            reset();
            clear();
            show.current?.focus(); // this button is disabled now: keep the focus in the sheet
          }}
        >
          Hapus filter
        </Button>
        <Button
          ref={show}
          size="lg"
          onClick={() => {
            reset();
            onOpenChange(false);
          }}
          className="min-w-0 flex-1"
        >
          Lihat {formatNumber(shown)} {noun}
        </Button>
      </div>
    </Dialog>
  );
}

export interface PhoneFilterBarProps extends FilterSources {
  spec: FilterSpecV1;
  onChange: (update: FilterUpdate) => void;
  members: Member[];
  labels: Label[];
  meId: string;
  shown: number;
  /** What the rows are: "task" (default) or "permintaan" (Intake). */
  noun?: string;
  fase2?: boolean;
  /** The row's last control (the layout switcher, spec §5.1). */
  trailing?: ReactNode;
  /**
   * The items of the toolbar's "⋯" menu (R28; Tabel's "Kolom…"): Radix DropdownMenu items. With any, a
   * 44 px "⋯" button sits before `trailing`.
   */
  more?: ReactNode;
  /** The "⋯" button, for a dialog opened from its menu to give the focus back to. */
  moreRef?: Ref<HTMLButtonElement>;
  /** Passed to the sheet's first row. */
  views?: ReactNode;
}

/** Phones (< 768 px): one row above the column tabs, the search box and "Filter · N", which opens FilterSheet. */
export function PhoneFilterBar({ spec, onChange, members, labels, meId, shown, noun = "task", fase2, statuses, cycles, modules, today, trailing, views, more, moreRef }: PhoneFilterBarProps) {
  const { draft, typed, update, clear } = useSearchDraft(spec, onChange);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const count = activeFilterCount(spec);
  return (
    <div role="search" aria-label={`Filter ${noun}`} className="flex shrink-0 items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          aria-label={`Cari ${noun}`}
          placeholder={`Cari ${noun}`}
          value={draft}
          onChange={(e) => typed(e.target.value)}
          className="min-h-11 w-full rounded-control border border-border-strong bg-surface pl-9 pr-2 text-base text-text placeholder:text-muted"
        />
      </div>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        // Some voices read the "·" aloud; the name still starts with the visible "Filter" (WCAG 2.5.3).
        aria-label={count ? `Filter, ${count} aktif` : "Filter"}
        onClick={() => setOpen(true)}
        className={cn(
          "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-control border px-3 text-base font-semibold",
          count ? "border-accent bg-accent/10 text-accent-text" : "border-border-strong bg-surface text-text",
        )}
      >
        <SlidersHorizontal aria-hidden className={cn("size-4", !!more && "max-[430px]:size-5")} />
        {/* With the ⋯ button beside it a small phone has no room for the word: the search box keeps it. */}
        <span className={cn(!!more && "max-[430px]:sr-only")}>Filter</span>
        {count > 0 && (
          <>
            <span className={cn(!!more && "max-[430px]:hidden")}>{" · "}</span>
            <span className="rounded-chip bg-accent-text px-1.5 text-xs leading-5 text-on-accent">{count}</span>
          </>
        )}
      </button>
      <FilterSheet
        open={open}
        onOpenChange={setOpen}
        filters={spec.filters}
        write={update}
        clear={clear}
        members={members}
        labels={labels}
        meId={meId}
        shown={shown}
        noun={noun}
        returnFocus={button}
        fase2={fase2}
        statuses={statuses}
        cycles={cycles}
        modules={modules}
        today={today}
        views={views}
      />
      {more && (
        <Menu.Root modal={false}>
          <Menu.Trigger
            ref={moreRef}
            aria-label="Lainnya"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-border-strong bg-surface text-text outline-none data-[state=open]:border-accent"
          >
            <MoreHorizontal aria-hidden className="size-5" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="end" sideOffset={4} aria-label="Lainnya" aria-labelledby={undefined} className="z-[60] min-w-56 rounded-card border border-border bg-surface p-1 shadow-card">
              {more}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
      {trailing}
    </div>
  );
}
