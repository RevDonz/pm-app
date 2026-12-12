"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { forwardRef, Fragment, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { categoryEmoji, PRIORITY_LABEL, sortedStatuses, TYPE_GLYPH, TYPE_NAME } from "@/lib/board";
import {
  activeFilterCount,
  ASSIGNEE_ME,
  ASSIGNEE_NONE,
  CYCLE_CURRENT,
  EMPTY_FILTER,
  FILTER_NONE,
  FILTER_PRIORITIES,
  FILTER_TYPES,
  filterChips,
  isFilterActive,
  MAX_Q,
  removeChip,
  toggleField,
  type ChipLookup,
  type FilterChip,
  type FilterSpecV1,
  type FilterUpdate,
  type ListField,
} from "@/lib/filter";
import { formatNumber } from "@/lib/number";
import type { Cycle, Label, Member, Module, Status } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { ALL_FIELDS, FieldStack, FilterChips, FilterPopover, MORE_FIELDS, usePendingFilters, V1_FIELDS, type FieldName } from "./FilterFields";

type Filters = FilterSpecV1["filters"];

/** How long the count waits for the filter to settle before it is read out. */
export const COUNT_ANNOUNCE_MS = 500;

export interface FilterOption {
  value: string;
  label: ReactNode;
}
type Option = FilterOption;

/** One field's dropdown: several values can be ticked; the menu stays open while ticking. */
function FilterMenu({
  label,
  short,
  options,
  selected,
  onToggle,
  empty = "Belum ada pilihan",
}: {
  /** The accessible name of the trigger and the menu. */
  label: string;
  /** Visible trigger text when it is shorter than `label`. */
  short?: string;
  /** Groups are separated by a line. */
  options: Option[][];
  /** What the menu shows ticked: the pending ticks until the URL answers (usePendingFilters), so a fast second click unticks. */
  selected: readonly string[];
  /** One value ticked or unticked (applied to the latest filter written, not to `selected`). */
  onToggle: (value: string, on: boolean) => void;
  empty?: string;
}) {
  const count = selected.length;
  const all = options.flat();
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={count ? `${label}, ${count} dipilih` : label}
        className={cn(
          "inline-flex min-h-9 items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-colors duration-150 ease-out",
          "data-[state=open]:border-accent",
          // Inactive: the form-control outline (border-strong), like the search box beside it.
          count ? "border-accent bg-accent/10 text-accent-text" : "border-border-strong bg-surface text-text hover:bg-bg",
        )}
      >
        {short ?? label}
        {count > 0 && (
          <span aria-hidden className="rounded-chip bg-accent-text px-1.5 text-xs leading-5 text-on-accent">
            {count}
          </span>
        )}
        <ChevronDown aria-hidden className="size-4 text-muted" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          align="start"
          sideOffset={4}
          aria-label={label}
          aria-labelledby={undefined}
          className="z-[60] max-h-80 min-w-56 overflow-y-auto rounded-card border border-border bg-surface p-1 shadow-card"
        >
          {all.length === 0 && <p className="px-3 py-2 text-sm text-muted">{empty}</p>}
          {options.map((group, gi) => (
            <Fragment key={gi}>
              {gi > 0 && group.length > 0 && <Menu.Separator className="my-1 h-px bg-border" />}
              {group.map((o) => {
                const on = selected.includes(o.value);
                return (
                  <Menu.CheckboxItem
                    key={o.value}
                    checked={on}
                    onSelect={(e) => e.preventDefault()}
                    onCheckedChange={(v) => onToggle(o.value, v === true)}
                    className="relative flex min-h-11 cursor-pointer items-center gap-2 rounded-control py-1.5 pl-8 pr-3 text-sm text-text outline-none data-[highlighted]:bg-bg md:min-h-9"
                  >
                    <Menu.ItemIndicator className="absolute left-2">
                      <Check aria-hidden className="size-4" />
                    </Menu.ItemIndicator>
                    {o.label}
                  </Menu.CheckboxItem>
                );
              })}
            </Fragment>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/**
 * The search box's text. It keeps its own draft so typing never waits for the
 * URL. `sent` holds what the box wrote that the URL has not echoed yet: an echo
 * of one of those (even a late one, "a" after "abc" was typed) leaves the draft
 * alone, and anything else is an outside change (Hapus filter, back/forward)
 * that replaces the draft. Every write is a change to the latest filter written
 * (FilterUpdate), never a whole filter built from `spec`: the URL reaches this
 * render later, and a whole filter would drop what was written in between (a
 * label ticked, then text typed at once).
 */
export function useSearchDraft(spec: FilterSpecV1, onChange: (update: FilterUpdate) => void) {
  const f = spec.filters;
  const [draft, setDraft] = useState(f.q);
  const [sent, setSent] = useState<string[]>([]);
  const [seenQ, setSeenQ] = useState(f.q);
  if (f.q !== seenQ) {
    setSeenQ(f.q);
    const echo = sent.indexOf(f.q.trim());
    if (echo >= 0) setSent(sent.slice(echo + 1));
    else {
      if (f.q.trim() !== draft.trim()) setDraft(f.q);
      setSent([]);
    }
  }
  const update = (change: (latest: Filters) => Filters) => onChange((latest) => ({ v: 1, filters: change(latest.filters) }));
  const toggle = (field: ListField, value: string, on: boolean) => update((latest) => toggleField(latest, field, value, on));
  const typed = (raw: string) => {
    // The api caps q at 200 characters (code points, ruling F33); the URL reader cuts there too.
    const chars = [...raw];
    const q = chars.length > MAX_Q ? chars.slice(0, MAX_Q).join("") : raw;
    setDraft(q);
    setSent((s) => [...s.slice(-49), q.trim()]);
    update((latest) => ({ ...latest, q }));
  };
  const clear = () => {
    setDraft("");
    setSent([]);
    onChange(EMPTY_FILTER);
  };
  return { draft, typed, toggle, update, clear };
}

/** The Fase 2 fields' sources (cycles, modules, statuses); absent fields offer no rows. */
export interface FilterSources {
  statuses?: Status[];
  cycles?: Cycle[];
  modules?: Module[];
  /** Today's WIB date, for the cycle states. */
  today?: string;
}

const NO_STATUSES: Status[] = [];
const NO_CYCLES: Cycle[] = [];
const NO_MODULES: Module[] = [];

/**
 * The options of every field, shared by the desktop menus, the popovers and
 * the phone sheet. `wrap`: long names wrap (the sheet and popovers) instead of
 * being cut with an ellipsis (the menus).
 */
export function useFilterOptions(
  members: Member[],
  labels: Label[],
  meId: string,
  { wrap = false, statuses = NO_STATUSES, cycles = NO_CYCLES, modules = NO_MODULES, today = "" }: { wrap?: boolean } & FilterSources = {},
) {
  const name = wrap ? "min-w-0 break-words [overflow-wrap:anywhere]" : "truncate";
  const others = members.filter((m) => m.id !== meId).sort((a, b) => a.name.localeCompare(b.name, "id"));
  const assigneeOptions: Option[][] = [
    [
      { value: ASSIGNEE_ME, label: "Saya" },
      { value: ASSIGNEE_NONE, label: "Tanpa penerima" },
    ],
    others.map((m) => ({
      value: m.id,
      label: (
        <>
          <Avatar name={m.name} color={m.avatar_color} size="sm" />
          <span className={name}>{m.name}</span>
        </>
      ),
    })),
  ];
  const labelOptions: Option[][] = [
    [...labels]
      .sort((a, b) => a.name.localeCompare(b.name, "id"))
      .map((l) => ({
        value: l.id,
        label: (
          <>
            <span aria-hidden className="size-2.5 shrink-0 rounded-full ring-1 ring-inset ring-black/10 [[data-theme=dark]_&]:ring-white/20" style={{ backgroundColor: l.color }} />
            <span className={name}>{l.name}</span>
          </>
        ),
      })),
  ];
  const typeOptions: Option[][] = [
    FILTER_TYPES.map((t) => ({
      value: t,
      label: (
        <>
          <span aria-hidden className="inline-block w-5 shrink-0 text-center">
            {TYPE_GLYPH[t]}
          </span>
          <span>{TYPE_NAME[t]}</span>
        </>
      ),
    })),
  ];
  const priorityOptions: Option[][] = [FILTER_PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] }))];
  // Newest first; the running one says so, an ended one too (it can still be filtered on).
  const cycleOptions: Option[][] = [
    [{ value: CYCLE_CURRENT, label: "Siklus berjalan" }],
    [...cycles]
      .sort((a, b) => (a.start_date < b.start_date ? 1 : a.start_date > b.start_date ? -1 : a.name.localeCompare(b.name, "id")))
      .map((c) => {
        const state = !today ? "" : c.end_date < today ? "berakhir" : c.start_date > today ? "akan datang" : "berjalan";
        return {
          value: c.id,
          label: (
            <>
              <span className={name}>{c.name}</span>
              {state && <span className="shrink-0 text-xs font-normal text-muted">{state}</span>}
            </>
          ),
        };
      }),
    [{ value: FILTER_NONE, label: "Tanpa siklus" }],
  ];
  const statusOptions: Option[][] = [
    sortedStatuses(statuses).map((st) => ({
      value: st.id,
      label: (
        <>
          <span aria-hidden className="inline-block w-5 shrink-0 text-center">
            {categoryEmoji(st.category)}
          </span>
          <span className={name}>{st.name}</span>
        </>
      ),
    })),
  ];
  const moduleOptions: Option[][] = [
    [...modules].sort((a, b) => a.name.localeCompare(b.name, "id")).map((m) => ({ value: m.id, label: <span className={name}>{m.name}</span> })),
    [{ value: FILTER_NONE, label: "Tanpa modul" }],
  ];
  return { assigneeOptions, labelOptions, typeOptions, priorityOptions, cycleOptions, statusOptions, moduleOptions };
}

/** What the chips need to name the ids (a missing one was deleted). */
export function useChipLookup(members: Member[], labels: Label[], { statuses = NO_STATUSES, cycles = NO_CYCLES, modules = NO_MODULES }: FilterSources): ChipLookup {
  return useMemo(
    () => ({
      members: new Map(members.map((m) => [m.id, m.name])),
      labels: new Map(labels.map((l) => [l.id, l.name])),
      statuses: new Map(statuses.map((s) => [s.id, s.name])),
      cycles: new Map(cycles.map((c) => [c.id, c.name])),
      modules: new Map(modules.map((m) => [m.id, m.name])),
    }),
    [members, labels, statuses, cycles, modules],
  );
}

/** The chip's field in the toolbar's terms. */
const CHIP_FIELD: Record<FilterChip["field"], FieldName> = {
  assignee_ids: "assignee",
  label_ids: "label",
  type: "type",
  priority: "priority",
  status_ids: "status",
  categories: "status",
  cycle_ids: "cycle",
  module_ids: "module",
  due: "due",
  start: "start",
  requester: "requester",
};

/** A toolbar button that opens a popover (forwardRef: Radix passes the trigger props and ref). */
const PopoverButton = forwardRef<HTMLButtonElement, ComponentProps<"button"> & { count: number }>(function PopoverButton(
  { count, className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      className={cn(
        "inline-flex min-h-9 items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-colors duration-150 ease-out",
        "data-[state=open]:border-accent",
        count ? "border-accent bg-accent/10 text-accent-text" : "border-border-strong bg-surface text-text hover:bg-bg",
        className,
      )}
    >
      {children}
    </button>
  );
});

export interface FilterBarProps extends FilterSources {
  spec: FilterSpecV1;
  onChange: (update: FilterUpdate) => void;
  members: Member[];
  labels: Label[];
  meId: string;
  /** Tasks that match. */
  shown: number;
  /** Tasks in the project; null when not known (a list still paging): "Menampilkan 12 permintaan". */
  total: number | null;
  /** What the rows are, in the count and the labels: "task" (default) or "permintaan" (Intake). */
  noun?: string;
  /** Says more than `noun` about what is counted ("task di papan"); then the count names it below 1280 px too. */
  countNoun?: string;
  /** The api speaks protocol 3: the Fase 2 fields (Siklus, Status, Modul, dates, Pemohon) show. */
  fase2?: boolean;
  /** The toolbar's last control, after the count (the layout switcher, spec §5.1). */
  trailing?: ReactNode;
  /**
   * The layout's own controls (Daftar's sort, Tabel's Kolom; spec §5.1 "Toolbar per tata letak"): on the count row, in the
   * order [layout controls] [count] [switcher]. Keep them compact (icon only below 1280 px): they share the
   * right-hand group and never add a row at 768–1279 px.
   */
  layoutControls?: ReactNode;
  /** Before the search box: the saved views menu (spec §5.4: "[Tampilan ▾] [Cari…] [filter] …"). */
  leading?: ReactNode;
}

/**
 * The desktop filter toolbar above the board and the list (spec §5.4, §5.7,
 * §5.9): text search, the fields, "Hapus filter", and at the right the
 * layout's own controls, the match count and the layout switcher.
 * - ≥ 1280 px: Penerima tugas, Label, Tipe, Prioritas and Siklus inline; Status,
 *   Modul, Tenggat, Tanggal mulai and Pemohon under "+ Filter". Chips show
 *   what the inline menus cannot: those fields' values and ids that no longer
 *   exist.
 * - 768–1279 px: one "Filter · N" button opens every field in a popover; the
 *   active filters are removable chips (only when any).
 * The chips wrap in the same row as the controls, before the count and the
 * view switch, so the toolbar takes at most two lines.
 */
export function FilterBar({ spec, onChange, members, labels, meId, shown, total, noun = "task", countNoun, fase2 = false, statuses, cycles, modules, today, trailing, leading, layoutControls }: FilterBarProps) {
  const f = spec.filters;
  const wide = useMediaQuery("(min-width: 1280px)");

  const { draft, typed, update, clear } = useSearchDraft(spec, onChange);
  // The boxes and menus show the pending ticks until the URL answers (a fast second click unticks).
  const { shown: ticks, change, reset } = usePendingFilters(f, update);
  const toggle = (field: ListField, value: string, on: boolean) => change((latest) => toggleField(latest, field, value, on));

  const active = isFilterActive(spec);
  const counted = total === null ? formatNumber(shown) : `${formatNumber(shown)} dari ${formatNumber(total)}`;
  const countText = `Menampilkan ${counted} ${countNoun ?? noun}`;

  // Read the count out once the filter has settled, not on every keystroke or on load.
  const [said, setSaid] = useState("");
  const latest = useRef(countText);
  useEffect(() => {
    latest.current = countText;
  }, [countText]);
  const filterKey = JSON.stringify(f);
  const firstKey = useRef(filterKey);
  useEffect(() => {
    if (filterKey === firstKey.current) return;
    firstKey.current = "";
    const t = setTimeout(() => {
      // The same sentence twice would not be read again: nudge it.
      setSaid((prev) => (prev === latest.current ? `${latest.current} ` : latest.current));
    }, COUNT_ANNOUNCE_MS);
    return () => clearTimeout(t);
  }, [filterKey]);

  const sources = { statuses, cycles, modules, today };
  const options = useFilterOptions(members, labels, meId, sources);
  const wrapped = useFilterOptions(members, labels, meId, { ...sources, wrap: true });
  const lookup = useChipLookup(members, labels, sources);
  const allChips = filterChips({ v: 1, filters: ticks }, lookup);
  const inline: readonly FieldName[] = fase2 ? [...V1_FIELDS, "cycle"] : V1_FIELDS;
  // Wide: chips only for what the inline menus cannot show or untick.
  const chips = wide ? allChips.filter((c) => c.deleted || !inline.includes(CHIP_FIELD[c.field])) : allChips;
  const removeOne = (c: FilterChip) => change((latest) => removeChip(latest, c));
  const clearAll = () => {
    reset();
    clear();
  };
  const fields = fase2 ? ALL_FIELDS : V1_FIELDS;
  const moreCount = activeFilterCount({ v: 1, filters: { ...EMPTY_FILTER.filters, ...pick(ticks, MORE_KEYS) } });
  const count = activeFilterCount({ v: 1, filters: ticks });
  // Below 1280 px the eye gets "12 dari 340" (the switcher and the chips need the room); the sentence stays whole for screen readers.
  const countShown =
    wide || total === null ? (
      countText
    ) : (
      <>
        <span className="sr-only">Menampilkan </span>
        {counted}
        {countNoun ? ` ${countNoun}` : <span className="sr-only"> {noun}</span>}
      </>
    );
  const countNode = (
    <p className="order-last ml-auto whitespace-nowrap text-sm tabular-nums text-muted" data-testid="filter-count">
      {countShown}
    </p>
  );

  return (
    <div role="search" aria-label={`Filter ${noun}`} className="flex shrink-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {leading}
        <div className="relative w-56 min-w-40 max-w-72 flex-1">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
          <input
            type="search"
            aria-label={`Cari ${noun}`}
            placeholder={`Cari ${noun}`}
            value={draft}
            onChange={(e) => typed(e.target.value)}
            className="min-h-9 w-full rounded-control border border-border-strong bg-surface pl-8 pr-2 text-sm text-text placeholder:text-muted hover:border-muted"
          />
        </div>
        {wide ? (
          <>
            <FilterMenu label="Penerima tugas" short="Penerima" options={options.assigneeOptions} selected={ticks.assignee_ids} onToggle={(v, on) => toggle("assignee_ids", v, on)} />
            <FilterMenu
              label="Label"
              options={options.labelOptions}
              selected={ticks.label_ids}
              onToggle={(v, on) => toggle("label_ids", v, on)}
              empty="Proyek ini belum punya label"
            />
            <FilterMenu label="Tipe" options={options.typeOptions} selected={ticks.type} onToggle={(v, on) => toggle("type", v, on)} />
            <FilterMenu label="Prioritas" options={options.priorityOptions} selected={ticks.priority} onToggle={(v, on) => toggle("priority", v, on)} />
            {fase2 && <FilterMenu label="Siklus" options={options.cycleOptions} selected={ticks.cycle_ids ?? []} onToggle={(v, on) => toggle("cycle_ids", v, on)} />}
            {fase2 && (
              <FilterPopover
                title="Filter lainnya"
                className="flex w-[22rem] flex-col"
                trigger={
                  <PopoverButton count={moreCount} aria-label={moreCount ? `Filter lainnya, ${moreCount} aktif` : "Filter lainnya"}>
                    {moreCount > 0 ? <SlidersHorizontal aria-hidden className="size-4" /> : <Plus aria-hidden className="size-4" />}
                    Filter
                    {moreCount > 0 && (
                      <span aria-hidden className="rounded-chip bg-accent-text px-1.5 text-xs leading-5 text-on-accent">
                        {moreCount}
                      </span>
                    )}
                  </PopoverButton>
                }
              >
                <FieldStack fields={MORE_FIELDS} options={wrapped} filters={ticks} change={change} className="flex flex-col gap-4" />
              </FilterPopover>
            )}
          </>
        ) : (
          <FilterPopover
            title="Filter"
            className="w-[min(40rem,calc(100vw-1rem))]"
            trigger={
              <PopoverButton count={count} aria-label={count ? `Filter, ${count} aktif` : "Filter"}>
                <SlidersHorizontal aria-hidden className="size-4" />
                Filter
                {count > 0 && (
                  <>
                    {" · "}
                    <span className="rounded-chip bg-accent-text px-1.5 text-xs leading-5 text-on-accent">{count}</span>
                  </>
                )}
              </PopoverButton>
            }
          >
            <FieldStack fields={fields} options={wrapped} filters={ticks} change={change} className="gap-x-6 sm:columns-2 *:mb-4 *:break-inside-avoid" />
          </FilterPopover>
        )}
        {active && (
          <button
            type="button"
            onClick={clearAll}
            className="inline-flex min-h-9 items-center gap-1 rounded-control px-2 text-sm font-semibold text-muted hover:bg-bg hover:text-text"
          >
            <X aria-hidden className="size-4" />
            Hapus filter
          </button>
        )}
        {/* One wrapping row: the chips come after the controls and before the count and the view switch (spec §5.4),
            which stay together at the right edge. When the controls fill a line, the second one is
            "chips … count | switch", so the toolbar never takes a third line just for the count. */}
        {/* flex-1 from a 10rem basis: the chips take the rest of a line and the right-hand group still fits
            beside them, so at 768–1279 px they never push [layout controls] [count] [switcher] to a line of
            their own (spec §5.1: no fourth toolbar row). */}
        {chips.length > 0 && (
          <div className="order-[9] min-w-0 flex-1 basis-40">
            <FilterChips chips={chips} onRemove={removeOne} />
          </div>
        )}
        {trailing || layoutControls ? (
          <div className="order-last ml-auto flex items-center gap-3">
            {layoutControls}
            <p className="whitespace-nowrap text-sm tabular-nums text-muted" data-testid="filter-count">
              {countShown}
            </p>
            {trailing}
          </div>
        ) : (
          countNode
        )}
      </div>
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
}

const MORE_KEYS = ["status_ids", "categories", "module_ids", "due", "start", "requester"] as const;

function pick<K extends keyof Filters>(f: Filters, keys: readonly K[]): Partial<Filters> {
  const out: Partial<Filters> = {};
  for (const k of keys) if (f[k] !== undefined) out[k] = f[k];
  return out;
}

/** Shown instead of the cards when a filter leaves nothing. */
export function NoFilterMatches({ onClear }: { onClear: () => void }) {
  return (
    <section className="mx-auto flex w-full max-w-md shrink-0 flex-col items-center gap-2 rounded-card border border-dashed border-border-strong bg-surface px-6 py-5 text-center">
      <p className="text-base font-semibold">Tidak ada task yang cocok dengan filter.</p>
      <p className="text-sm text-muted">Coba ubah atau hapus sebagian filter.</p>
      {/* Not a second "Hapus filter" next to the toolbar's: the visible text is the whole name (WCAG 2.5.3). */}
      <Button variant="secondary" onClick={onClear} className="mt-1">
        Hapus semua filter
      </Button>
    </section>
  );
}
