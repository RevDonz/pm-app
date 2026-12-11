"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PRIORITY_LABEL, TYPE_LABEL } from "@/lib/board";
import {
  ASSIGNEE_ME,
  ASSIGNEE_NONE,
  EMPTY_FILTER,
  FILTER_PRIORITIES,
  FILTER_TYPES,
  isFilterActive,
  type FilterSpecV1,
} from "@/lib/filter";
import type { Label, Member } from "@/lib/types";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";

type Filters = FilterSpecV1["filters"];

/** How long the count waits for the filter to settle before it is read out. */
export const COUNT_ANNOUNCE_MS = 500;

interface Option {
  value: string;
  label: ReactNode;
}

/** One field's dropdown: several values can be ticked; the menu stays open while ticking. */
function FilterMenu({
  label,
  options,
  selected,
  onChange,
  empty = "Belum ada pilihan",
}: {
  label: string;
  /** Groups are separated by a line. */
  options: Option[][];
  selected: string[];
  onChange: (values: string[]) => void;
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
          count ? "border-accent bg-accent/10 text-accent-text" : "border-border bg-surface text-text hover:bg-bg",
        )}
      >
        {label}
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
            <Menu.Group key={gi}>
              {gi > 0 && group.length > 0 && <Menu.Separator className="my-1 h-px bg-border" />}
              {group.map((o) => {
                const on = selected.includes(o.value);
                return (
                  <Menu.CheckboxItem
                    key={o.value}
                    checked={on}
                    onSelect={(e) => e.preventDefault()}
                    onCheckedChange={(v) => onChange(v === true ? [...selected, o.value] : selected.filter((x) => x !== o.value))}
                    className="relative flex min-h-11 cursor-pointer items-center gap-2 rounded-control py-1.5 pl-8 pr-3 text-sm text-text outline-none data-[highlighted]:bg-bg md:min-h-9"
                  >
                    <Menu.ItemIndicator className="absolute left-2">
                      <Check aria-hidden className="size-4" />
                    </Menu.ItemIndicator>
                    {o.label}
                  </Menu.CheckboxItem>
                );
              })}
            </Menu.Group>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export interface FilterBarProps {
  spec: FilterSpecV1;
  onChange: (spec: FilterSpecV1) => void;
  members: Member[];
  labels: Label[];
  meId: string;
  /** Tasks that match. */
  shown: number;
  /** Tasks in the project. */
  total: number;
  /** Extra controls after the filters (the List's sort). */
  children?: ReactNode;
}

/**
 * The desktop filter toolbar above the board and the list (spec §5.7): text
 * search, one dropdown per field, "Hapus filter", the List's sort, and the
 * match count at the right. It may wrap to two rows on narrow desktops.
 */
export function FilterBar({ spec, onChange, members, labels, meId, shown, total, children }: FilterBarProps) {
  const f = spec.filters;
  const set = (patch: Partial<Filters>) => onChange({ v: 1, filters: { ...f, ...patch } });

  // The text box keeps its own draft so typing never waits for the URL; a change
  // from outside (Hapus filter, back/forward) replaces the draft.
  const [draft, setDraft] = useState(f.q);
  const [seenQ, setSeenQ] = useState(f.q);
  if (f.q !== seenQ) {
    setSeenQ(f.q);
    if (f.q.trim() !== draft.trim()) setDraft(f.q);
  }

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
          <span className="truncate">{m.name}</span>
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
            <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: l.color }} />
            <span className="truncate">{l.name}</span>
          </>
        ),
      })),
  ];
  const typeOptions: Option[][] = [FILTER_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))];
  const priorityOptions: Option[][] = [FILTER_PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABEL[p] }))];

  return (
    <div role="search" aria-label="Filter task" className="flex shrink-0 flex-wrap items-center gap-2">
      <div className="relative">
        <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <input
          type="search"
          aria-label="Cari task"
          placeholder="Cari kode atau judul"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            set({ q: e.target.value });
          }}
          className="min-h-9 w-56 rounded-control border border-border-strong bg-surface pl-8 pr-2 text-sm text-text placeholder:text-muted hover:border-muted"
        />
      </div>
      <FilterMenu label="Penerima tugas" options={assigneeOptions} selected={f.assignee_ids} onChange={(v) => set({ assignee_ids: v })} />
      <FilterMenu label="Label" options={labelOptions} selected={f.label_ids} onChange={(v) => set({ label_ids: v })} empty="Proyek ini belum punya label" />
      <FilterMenu label="Tipe" options={typeOptions} selected={f.type} onChange={(v) => set({ type: v as Filters["type"] })} />
      <FilterMenu label="Prioritas" options={priorityOptions} selected={f.priority} onChange={(v) => set({ priority: v as Filters["priority"] })} />
      {active && (
        <button
          type="button"
          onClick={() => {
            setDraft("");
            onChange(EMPTY_FILTER);
          }}
          className="inline-flex min-h-9 items-center gap-1 rounded-control px-2 text-sm font-semibold text-muted hover:bg-bg hover:text-text"
        >
          <X aria-hidden className="size-4" />
          Hapus filter
        </button>
      )}
      {children}
      <p className="ml-auto text-sm text-muted" data-testid="filter-count">
        {countText}
      </p>
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
}

/** Shown instead of the cards when a filter leaves nothing. */
export function NoFilterMatches({ onClear }: { onClear: () => void }) {
  return (
    <section className="mx-auto flex w-full max-w-md shrink-0 flex-col items-center gap-3 rounded-card border border-dashed border-border-strong bg-surface px-6 py-8 text-center">
      <p className="text-base font-semibold">Tidak ada task yang cocok dengan filter.</p>
      <Button variant="secondary" onClick={onClear}>
        Hapus filter
      </Button>
    </section>
  );
}
