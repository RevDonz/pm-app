"use client";

import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { Fragment, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  REQUESTER_NAME,
  REQUESTER_VALUES,
  sameFilterIgnoringOrder,
  setField,
  toggleField,
  type FilterChip,
  type FilterSpecV1,
  type ListField,
} from "@/lib/filter";
import { cn } from "@/components/ui/cn";
import { DateFilterField } from "./DateFilterField";
import type { FilterOption } from "./FilterBar";

type Filters = FilterSpecV1["filters"];

/** The boxes compare without the search text (it has its own draft and is typed while a popover is open). */
const sameTicks = (a: Filters, b: Filters) => sameFilterIgnoringOrder({ v: 1, filters: { ...a, q: "" } }, { v: 1, filters: { ...b, q: "" } });

/**
 * The filter the controls show while the URL catches up. A write reaches
 * `filters` a render or more later (the URL answers in a transition), so until
 * then the controls show what was ticked: a box never flips back for a frame,
 * and a fast second click on the same row unticks it instead of ticking it
 * again. Each write's expected result is queued; an echo of one of them (in
 * any order inside a field) drops it and the ones before, and any other change
 * of `filters` (Hapus filter, back/forward) is an outside change that ends the
 * pending state at once.
 */
export function usePendingFilters(filters: Filters, write: (change: (latest: Filters) => Filters) => void) {
  const [pending, setPending] = useState<{ shown: Filters; expect: Filters[] } | null>(null);
  const [seen, setSeen] = useState(filters);
  if (seen !== filters && !sameTicks(seen, filters)) {
    setSeen(filters);
    if (pending) {
      const at = pending.expect.findIndex((e) => sameTicks(e, filters));
      setPending(at < 0 || at === pending.expect.length - 1 ? null : { shown: pending.shown, expect: pending.expect.slice(at + 1) });
    }
  }
  const shown = pending ? { ...pending.shown, q: filters.q } : filters;
  const change = (fn: (latest: Filters) => Filters) => {
    const next = fn(shown);
    setPending({ shown: next, expect: [...(pending?.expect ?? []), next] });
    write(fn);
  };
  const reset = useCallback(() => setPending(null), []);
  return { shown, change, reset };
}

/** One field as ticked boxes; groups are separated by a line. Changes apply at once. */
export function CheckField({
  legend,
  options,
  selected,
  onToggle,
  empty,
  grid = false,
  large = false,
}: {
  legend: string;
  options: FilterOption[][];
  selected: readonly string[];
  /** One value ticked or unticked. */
  onToggle: (value: string, on: boolean) => void;
  empty?: string;
  /** Short options (Tipe, Prioritas) sit two per row. */
  grid?: boolean;
  /** Phone sheet: 44 px rows and 16 px text. */
  large?: boolean;
}) {
  const all = options.flat();
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-sm font-semibold text-muted">{legend}</legend>
      {all.length === 0 && empty && <p className="py-2 text-sm text-muted">{empty}</p>}
      {options.map((group, gi) =>
        group.length === 0 ? null : (
          <Fragment key={gi}>
            {gi > 0 && options.slice(0, gi).some((g) => g.length > 0) && <hr className="my-1 border-border" />}
            <div className={cn(grid ? "grid grid-cols-2 gap-x-3" : "flex flex-col")}>
              {group.map((o) => (
                <label
                  key={o.value}
                  className={cn("flex cursor-pointer items-center gap-3 rounded-control px-1 hover:bg-bg", large ? "min-h-11 text-base" : "min-h-9 text-sm")}
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(o.value)}
                    onChange={(e) => onToggle(o.value, e.target.checked)}
                    className={cn("shrink-0 accent-[var(--accent)]", large ? "size-5" : "size-4")}
                  />
                  <span className="flex min-w-0 items-center gap-2">{o.label}</span>
                </label>
              ))}
            </div>
          </Fragment>
        ),
      )}
    </fieldset>
  );
}

/** Pemohon: Semua, Ada pemohon (an email), Tanpa pemohon. */
export function RequesterField({ value, onChange, large = false }: { value: string | undefined; onChange: (v: string | undefined) => void; large?: boolean }) {
  const id = useId();
  const options: [string, string][] = [["", "Semua"], ...REQUESTER_VALUES.map((v): [string, string] => [v, REQUESTER_NAME[v]])];
  return (
    <fieldset className="flex flex-col gap-0.5">
      <legend className="mb-1 text-sm font-semibold text-muted">Pemohon</legend>
      <div className="grid grid-cols-2 gap-x-3">
        {options.map(([v, label]) => (
          <label key={v || "all"} className={cn("flex cursor-pointer items-center gap-3 rounded-control px-1 hover:bg-bg", large ? "min-h-11 text-base" : "min-h-9 text-sm")}>
            <input
              type="radio"
              name={`${id}-requester`}
              checked={(value ?? "") === v}
              onChange={() => onChange(v || undefined)}
              className={cn("shrink-0 accent-[var(--accent)]", large ? "size-5" : "size-4")}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The options of every field, as useFilterOptions returns them. */
export interface FieldOptions {
  assigneeOptions: FilterOption[][];
  labelOptions: FilterOption[][];
  typeOptions: FilterOption[][];
  priorityOptions: FilterOption[][];
  cycleOptions: FilterOption[][];
  statusOptions: FilterOption[][];
  moduleOptions: FilterOption[][];
}

export type FieldName = "assignee" | "label" | "type" | "priority" | "cycle" | "status" | "module" | "due" | "start" | "requester";

/** Every field in toolbar order; the board's Fase 2 fields need a protocol 3 api. */
export const ALL_FIELDS: readonly FieldName[] = ["assignee", "label", "type", "priority", "cycle", "status", "module", "due", "start", "requester"];
export const V1_FIELDS: readonly FieldName[] = ["assignee", "label", "type", "priority"];
/** What the wide toolbar keeps under "+ Filter". */
export const MORE_FIELDS: readonly FieldName[] = ["status", "module", "due", "start", "requester"];

/** A stack of fields as boxes, radios and dates (the phone sheet and the toolbar popovers). */
export function FieldStack({
  fields,
  options,
  filters,
  change,
  large = false,
  className,
}: {
  fields: readonly FieldName[];
  options: FieldOptions;
  filters: Filters;
  /** A change applied to the latest filter written. */
  change: (fn: (latest: Filters) => Filters) => void;
  large?: boolean;
  className?: string;
}) {
  const toggle = (field: ListField) => (value: string, on: boolean) => change((latest) => toggleField(latest, field, value, on));
  const one = (name: FieldName): ReactNode => {
    switch (name) {
      case "assignee":
        return <CheckField key={name} legend="Penerima tugas" options={options.assigneeOptions} selected={filters.assignee_ids} onToggle={toggle("assignee_ids")} large={large} />;
      case "label":
        return (
          <CheckField
            key={name}
            legend="Label"
            options={options.labelOptions}
            selected={filters.label_ids}
            onToggle={toggle("label_ids")}
            empty="Proyek ini belum punya label"
            large={large}
          />
        );
      case "type":
        return <CheckField key={name} legend="Tipe" options={options.typeOptions} selected={filters.type} onToggle={toggle("type")} grid large={large} />;
      case "priority":
        return <CheckField key={name} legend="Prioritas" options={options.priorityOptions} selected={filters.priority} onToggle={toggle("priority")} grid large={large} />;
      case "cycle":
        return <CheckField key={name} legend="Siklus" options={options.cycleOptions} selected={filters.cycle_ids ?? []} onToggle={toggle("cycle_ids")} large={large} />;
      case "status":
        return <CheckField key={name} legend="Status" options={options.statusOptions} selected={filters.status_ids ?? []} onToggle={toggle("status_ids")} large={large} />;
      case "module":
        return <CheckField key={name} legend="Modul" options={options.moduleOptions} selected={filters.module_ids ?? []} onToggle={toggle("module_ids")} large={large} />;
      case "due":
      case "start":
        return (
          <DateFilterField
            key={name}
            field={name}
            legend={name === "due" ? "Tenggat" : "Tanggal mulai"}
            value={filters[name]}
            onChange={(d) => change((latest) => setField(latest, name, d))}
            large={large}
          />
        );
      case "requester":
        return <RequesterField key={name} value={filters.requester} onChange={(v) => change((latest) => setField(latest, "requester", v))} large={large} />;
    }
  };
  return <div className={className}>{fields.map(one)}</div>;
}

/**
 * Active filters as chips, each with its own remove button. Ids that no longer
 * exist read "Label terhapus" (and so on): they match nothing, and this is the
 * only place they can be removed.
 */
export function FilterChips({ chips, onRemove, large = false, label = "Filter aktif" }: { chips: FilterChip[]; onRemove: (chip: FilterChip) => void; large?: boolean; label?: string }) {
  if (chips.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-wrap items-center gap-1.5">
      {chips.map((c) => (
        <li
          key={`${c.field}:${c.value}`}
          className={cn(
            "inline-flex items-center rounded-chip border pl-2.5 font-semibold",
            large ? "min-h-11 text-sm" : "min-h-8 text-xs",
            c.deleted ? "border-dashed border-border-strong bg-surface text-muted" : "border-accent/40 bg-accent/10 text-accent-text",
          )}
        >
          <span className="py-1" title={c.deleted ? "Sudah dihapus: filter ini tidak cocok dengan task apa pun." : undefined}>
            {c.label}
          </span>
          <button
            type="button"
            aria-label={`Hapus filter ${c.label}`}
            onClick={() => onRemove(c)}
            className={cn("inline-flex items-center justify-center rounded-chip hover:bg-bg/80", large ? "size-11" : "size-8")}
          >
            <X aria-hidden className="size-3.5" />
          </button>
        </li>
      ))}
    </ul>
  );
}

const POPOVER_GAP = 4;
const VIEWPORT_MARGIN = 8;

/**
 * A non-modal panel under its trigger (Radix Dialog with modal={false}): the
 * focus moves in, Escape or a click outside closes it, the focus returns to the
 * trigger. It is placed with fixed coordinates and kept inside the window, so
 * a trigger near the right edge still shows the whole panel.
 */
export function FilterPopover({
  trigger,
  title,
  children,
  className,
}: {
  /** The Radix trigger's child (a button, asChild). */
  trigger: ReactNode;
  /** The dialog's accessible name. */
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const place = useCallback(() => {
    const a = anchor.current?.getBoundingClientRect();
    const p = panel.current;
    if (!a || !p) return;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(a.left, window.innerWidth - p.offsetWidth - VIEWPORT_MARGIN));
    const top = a.bottom + POPOVER_GAP;
    setPos({ top, left, maxHeight: Math.max(160, window.innerHeight - top - VIEWPORT_MARGIN) });
  }, []);
  // The portal mounts the panel a render after the dialog opens: place it once it exists (its width is known then).
  const setPanel = useCallback(
    (el: HTMLDivElement | null) => {
      panel.current = el;
      if (el) place();
    },
    [place],
  );
  useLayoutEffect(() => {
    if (!open) return;
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  return (
    <RadixDialog.Root open={open} onOpenChange={setOpen} modal={false}>
      <span ref={anchor} className="inline-flex">
        <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>
      </span>
      <RadixDialog.Portal>
        <RadixDialog.Content
          ref={setPanel}
          aria-describedby={undefined}
          style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { visibility: "hidden", top: 0, left: 0 }}
          className={cn("fixed z-[60] overflow-y-auto overscroll-contain rounded-card border border-border bg-surface p-4 text-text shadow-card", className)}
        >
          <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
