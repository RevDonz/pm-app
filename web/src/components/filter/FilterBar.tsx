"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { PRIORITY_LABEL } from "@/lib/board";
import {
  ASSIGNEE_ME,
  ASSIGNEE_NONE,
  EMPTY_FILTER,
  FILTER_PRIORITIES,
  FILTER_TYPES,
  isFilterActive,
  toggleField,
  type FilterSpecV1,
  type FilterUpdate,
  type ListField,
} from "@/lib/filter";
import type { ItemType, Label, Member } from "@/lib/types";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";

type Filters = FilterSpecV1["filters"];

/** The type menu's rows: the glyph in an aligned slot (Task has none), the name read out alone. */
const TYPE_GLYPH: Record<ItemType, string> = { task: "", bug: "🐞", feature: "✨" };
const TYPE_NAME: Record<ItemType, string> = { task: "Task", bug: "Bug", feature: "Fitur" };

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
  selected: string[];
  /** One value ticked or unticked (applied to the latest filter written, not to `selected`, which may lag). */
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
  const typed = (q: string) => {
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

/**
 * The options of the four fields, shared by the desktop menus and the phone
 * sheet. `wrap`: long member and label names wrap (the sheet) instead of being
 * cut with an ellipsis (the menus).
 */
export function useFilterOptions(members: Member[], labels: Label[], meId: string, { wrap = false }: { wrap?: boolean } = {}) {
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
  return { assigneeOptions, labelOptions, typeOptions, priorityOptions };
}

export interface FilterBarProps {
  spec: FilterSpecV1;
  onChange: (update: FilterUpdate) => void;
  members: Member[];
  labels: Label[];
  meId: string;
  /** Tasks that match. */
  shown: number;
  /** Tasks in the project. */
  total: number;
  /** Extra controls after the filters (the List's sort). */
  children?: ReactNode;
  /** The toolbar's last control, after the count (the Papan | Daftar switch, spec §5.4). */
  trailing?: ReactNode;
}

/**
 * The desktop filter toolbar above the board and the list (spec §5.7): text
 * search, one dropdown per field, "Hapus filter", the List's sort, and the
 * match count at the right. It may wrap to two rows on narrow desktops.
 */
export function FilterBar({ spec, onChange, members, labels, meId, shown, total, children, trailing }: FilterBarProps) {
  const f = spec.filters;

  const { draft, typed, toggle, clear } = useSearchDraft(spec, onChange);

  const active = isFilterActive(spec);
  const countText = `Menampilkan ${shown} dari ${total} task`;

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
      setSaid((prev) => (prev === latest.current ? `${latest.current} ` : latest.current));
    }, COUNT_ANNOUNCE_MS);
    return () => clearTimeout(t);
  }, [filterKey]);

  const { assigneeOptions, labelOptions, typeOptions, priorityOptions } = useFilterOptions(members, labels, meId);

  return (
    <div role="search" aria-label="Filter task" className="flex shrink-0 flex-wrap items-center gap-2">
      <div className="relative w-56 min-w-40 max-w-72 flex-1">
        <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          aria-label="Cari task"
          placeholder="Cari kode atau judul"
          value={draft}
          onChange={(e) => typed(e.target.value)}
          className="min-h-9 w-full rounded-control border border-border-strong bg-surface pl-8 pr-2 text-sm text-text placeholder:text-muted hover:border-muted"
        />
      </div>
      <FilterMenu label="Penerima tugas" short="Penerima" options={assigneeOptions} selected={f.assignee_ids} onToggle={(v, on) => toggle("assignee_ids", v, on)} />
      <FilterMenu label="Label" options={labelOptions} selected={f.label_ids} onToggle={(v, on) => toggle("label_ids", v, on)} empty="Proyek ini belum punya label" />
      <FilterMenu label="Tipe" options={typeOptions} selected={f.type} onToggle={(v, on) => toggle("type", v, on)} />
      <FilterMenu label="Prioritas" options={priorityOptions} selected={f.priority} onToggle={(v, on) => toggle("priority", v, on)} />
      {active && (
        <button
          type="button"
          onClick={clear}
          className="inline-flex min-h-9 items-center gap-1 rounded-control px-2 text-sm font-semibold text-muted hover:bg-bg hover:text-text"
        >
          <X aria-hidden className="size-4" />
          Hapus filter
        </button>
      )}
      {children}
      {/* The count and the last control wrap together and stay at the right edge. */}
      <div className="ml-auto flex items-center gap-3">
        <p className="whitespace-nowrap text-sm tabular-nums text-muted" data-testid="filter-count">
          {countText}
        </p>
        {trailing}
      </div>
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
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
