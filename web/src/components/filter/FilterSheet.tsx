"use client";

import { Search, SlidersHorizontal } from "lucide-react";
import { Fragment, useRef, useState, type ReactNode, type RefObject } from "react";
import { activeFilterCount, isFilterActive, sameFilter, toggleField, type FilterSpecV1, type FilterUpdate, type ListField } from "@/lib/filter";
import type { Label, Member } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/components/ui/cn";
import { useFilterOptions, useSearchDraft, type FilterOption } from "./FilterBar";

type Filters = FilterSpecV1["filters"];

/** One field as ticked boxes; groups are separated by a line. Changes apply at once. */
function Field({
  legend,
  options,
  selected,
  onToggle,
  empty,
  grid = false,
}: {
  legend: string;
  options: FilterOption[][];
  selected: string[];
  /** One value ticked or unticked. */
  onToggle: (value: string, on: boolean) => void;
  empty?: string;
  /** Short options (Tipe, Prioritas) sit two per row. */
  grid?: boolean;
}) {
  const all = options.flat();
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm font-semibold text-muted">{legend}</legend>
      {all.length === 0 && empty && <p className="py-2 text-sm text-muted">{empty}</p>}
      {options.map((group, gi) =>
        group.length === 0 ? null : (
          <Fragment key={gi}>
            {gi > 0 && <hr className="my-1 border-border" />}
            <div className={cn(grid ? "grid grid-cols-2 gap-x-3" : "flex flex-col")}>
              {group.map((o) => {
                const on = selected.includes(o.value);
                return (
                  <label key={o.value} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-control px-1 text-base hover:bg-bg">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={(e) => onToggle(o.value, e.target.checked)}
                      className="size-5 shrink-0 accent-[var(--accent)]"
                    />
                    <span className="flex min-w-0 items-center gap-2">{o.label}</span>
                  </label>
                );
              })}
            </div>
          </Fragment>
        ),
      )}
    </fieldset>
  );
}

export interface FilterSheetProps {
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
  /** Gets the focus back when the sheet closes (the "Filter" button: the sheet has no Radix trigger). */
  returnFocus?: RefObject<HTMLElement | null>;
}

/**
 * The phone's filter fields in the Dialog's `sheet` variant (spec §5.7; the
 * `drawer` belongs to navigation). Every tick applies at once, so the board
 * behind it is already filtered; the footer stays at the bottom of the sheet,
 * above the system bar (--sysbar-h) when that is up.
 */
export function FilterSheet({ open, onOpenChange, filters, write, clear, members, labels, meId, shown, returnFocus }: FilterSheetProps) {
  const { assigneeOptions, labelOptions, typeOptions, priorityOptions } = useFilterOptions(members, labels, meId, { wrap: true });
  // The URL answers a write a moment later (a transition): until it shows what
  // was ticked, the boxes show the ticks, so a box never flips back for a frame
  // and a second quick tick builds on the first.
  const [ticked, setTicked] = useState<Filters | null>(null);
  if (ticked && sameFilter({ v: 1, filters: ticked }, { v: 1, filters: { ...filters, q: ticked.q } })) setTicked(null);
  const f = ticked ?? filters;
  const toggle = (field: ListField, value: string, on: boolean) => {
    setTicked(toggleField(f, field, value, on));
    write((latest) => toggleField(latest, field, value, on));
  };
  const active = isFilterActive({ v: 1, filters: f });
  const show = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setTicked(null);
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
        <Field legend="Penerima tugas" options={assigneeOptions} selected={f.assignee_ids} onToggle={(v, on) => toggle("assignee_ids", v, on)} />
        <Field legend="Label" options={labelOptions} selected={f.label_ids} onToggle={(v, on) => toggle("label_ids", v, on)} empty="Proyek ini belum punya label" />
        <Field legend="Tipe" options={typeOptions} selected={f.type} onToggle={(v, on) => toggle("type", v, on)} grid />
        <Field legend="Prioritas" options={priorityOptions} selected={f.priority} onToggle={(v, on) => toggle("priority", v, on)} grid />
      </div>
      <div data-testid="filter-sheet-footer" className="-mx-4 flex shrink-0 gap-2 border-t border-border bg-surface px-4 py-3">
        <Button
          variant="secondary"
          size="lg"
          disabled={!active}
          onClick={() => {
            setTicked(null);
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
            setTicked(null);
            onOpenChange(false);
          }}
          className="min-w-0 flex-1"
        >
          Lihat {shown} task
        </Button>
      </div>
    </Dialog>
  );
}

export interface PhoneFilterBarProps {
  spec: FilterSpecV1;
  onChange: (update: FilterUpdate) => void;
  members: Member[];
  labels: Label[];
  meId: string;
  shown: number;
  /** The row's last control (the Papan | Daftar switch, spec §5.4). */
  trailing?: ReactNode;
}

/** Phones (< 768 px): one row above the column tabs, the search box and "Filter · N", which opens FilterSheet. */
export function PhoneFilterBar({ spec, onChange, members, labels, meId, shown, trailing }: PhoneFilterBarProps) {
  const { draft, typed, update, clear } = useSearchDraft(spec, onChange);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const count = activeFilterCount(spec);
  return (
    <div role="search" aria-label="Filter task" className="flex shrink-0 items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          aria-label="Cari task"
          placeholder="Cari kode atau judul"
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
        <SlidersHorizontal aria-hidden className="size-4" />
        Filter
        {count > 0 && (
          <>
            {" · "}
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
        returnFocus={button}
      />
      {trailing}
    </div>
  );
}
