"use client";

import { memo, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { cn } from "@/components/ui/cn";
import { num } from "@/lib/csvImport";
import type { Member } from "@/lib/types";

export interface MappingRow {
  key: string;
  name: string;
  /** Under the name: an address, a handle. */
  sub?: string;
  /** "7 issue"; absent when the source does not say. */
  count?: string;
  /** Shown instead of the select: this row needs no choice. */
  fixed?: string;
}
export interface MappingOption {
  value: string;
  label: string;
}

/** The members as options; two of the same name are told apart by their handle. */
export function memberOptions(members: Member[]): MappingOption[] {
  const seen = new Map<string, number>();
  for (const m of members) seen.set(m.name, (seen.get(m.name) ?? 0) + 1);
  return members.map((m) => ({ value: m.id, label: seen.get(m.name)! > 1 ? `${m.name} (@${m.handle})` : m.name }));
}

/** From this many rows on, the list gets a search field. */
const SEARCH_FROM = 12;
/** Rows drawn at once (each has a select with every target); the rest on request or by searching. */
const PAGE = 100;

const grid = "md:grid md:grid-cols-[minmax(0,1fr)_7rem_minmax(0,20rem)] md:items-center md:gap-4";

/**
 * Source name · count · target, as a table from md up and as cards on phones (spec §5.10.4). Native selects:
 * a phone opens its own sheet, and typing a letter jumps to an option on a keyboard.
 */
export function MappingList({
  rows,
  options,
  empty,
  valueOf,
  onChange,
  required = false,
  head,
  what,
}: {
  rows: MappingRow[];
  options: MappingOption[];
  /** The option for "no target". */
  empty: string;
  valueOf: (key: string) => string;
  onChange: (key: string, value: string) => void;
  /** An empty choice is marked as missing. */
  required?: boolean;
  head: { name: string; count: string; target: string };
  /** "status", "orang": for the search field. */
  what: string;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const q = query.trim().toLocaleLowerCase("id");
  const found = useMemo(() => (q === "" ? rows : rows.filter((r) => `${r.name}\n${r.sub ?? ""}`.toLocaleLowerCase("id").includes(q))), [rows, q]);
  // Every status must be mapped, so none of a required list hides behind "Tampilkan lagi" (the api allows 200).
  const shown = required ? found : found.slice(0, limit);
  const list = useRef<HTMLUListElement>(null);
  const missing = required ? rows.filter((r) => !r.fixed && valueOf(r.key) === "").length : 0;
  const toMissing = () => {
    flushSync(() => setQuery("")); // a row the search hides has to be there first
    list.current?.querySelector<HTMLSelectElement>("[data-missing] select")?.focus();
  };
  // The same elements for every select: React skips them when one choice changes.
  const optionEls = useMemo(
    () =>
      options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      )),
    [options],
  );

  return (
    <div className="flex flex-col gap-3">
      {rows.length >= SEARCH_FROM && (
        <div className="flex flex-col gap-1 md:max-w-sm">
          <label htmlFor={`${id}-q`} className="text-sm font-semibold">
            Cari {what}
          </label>
          <input
            id={`${id}-q`}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            className="min-h-11 w-full rounded-control border border-border-strong bg-surface px-3 text-base md:min-h-10"
          />
          <p role="status" className="text-sm text-muted">
            {q !== "" && (found.length === 0 ? `Tidak ada ${what} yang cocok.` : `${num(found.length)} dari ${num(rows.length)} ${what} cocok.`)}
          </p>
          {missing > 0 && (
            <button type="button" onClick={toMissing} className="min-h-11 self-start text-left font-semibold text-accent-text underline underline-offset-2 md:min-h-9">
              Ke {what} yang belum dipetakan ({num(missing)})
            </button>
          )}
        </div>
      )}
      <div className={cn("hidden border-b border-border px-1 pb-2 text-sm font-semibold text-muted", grid)} aria-hidden>
        <span>{head.name}</span>
        <span className="text-right">{head.count}</span>
        <span>{head.target}</span>
      </div>
      <ul ref={list} className="flex flex-col gap-3 md:gap-0 md:divide-y md:divide-border">
        {shown.map((r) => (
          <Row key={r.key} row={r} value={r.fixed ? "" : valueOf(r.key)} onChange={onChange} required={required} empty={empty} optionEls={optionEls} target={head.target} />
        ))}
      </ul>
      {found.length > shown.length && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted">
            {num(shown.length)} dari {num(found.length)} {what} ditampilkan.
          </p>
          <button type="button" onClick={() => setLimit((n) => n + PAGE)} className="min-h-11 font-semibold text-accent-text underline underline-offset-2 md:min-h-9">
            Tampilkan lagi
          </button>
        </div>
      )}
    </div>
  );
}

const Row = memo(function Row({
  row,
  value,
  onChange,
  required,
  empty,
  optionEls,
  target,
}: {
  row: MappingRow;
  value: string;
  onChange: (key: string, value: string) => void;
  required: boolean;
  empty: string;
  optionEls: ReactNode;
  target: string;
}) {
  const id = useId();
  const missing = required && value === "" && !row.fixed;
  return (
    <li
      data-mapping-row={row.name}
      data-missing={missing || undefined}
      className={cn("flex flex-col gap-2 rounded-control border p-3 md:rounded-none md:border-0 md:px-1 md:py-2", grid, missing ? "border-warning-fg/60" : "border-border")}
    >
      <div className="flex min-w-0 items-baseline justify-between gap-3 md:contents">
        <div className="min-w-0">
          <p id={`${id}-n`} className="font-semibold [overflow-wrap:anywhere]">
            <bdi>{row.name || "(tanpa nama)"}</bdi>
          </p>
          {row.sub && (
            <p className="text-sm text-muted [overflow-wrap:anywhere]">
              <bdi>{row.sub}</bdi>
            </p>
          )}
        </div>
        <p id={`${id}-c`} className="shrink-0 text-sm text-muted tabular-nums md:text-right">
          {row.count}
        </p>
      </div>
      {row.fixed ? (
        <p className="text-sm text-muted">{row.fixed}</p>
      ) : (
        <>
          <span id={`${id}-t`} className="sr-only">
            {target}
          </span>
          <select
            value={value}
            onChange={(e) => onChange(row.key, e.target.value)}
            aria-labelledby={`${id}-n ${id}-c ${id}-t`}
            aria-invalid={missing || undefined}
            className={cn(
              // scroll margin: focus never hides under the sticky Kembali/Lanjut bar.
              "min-h-11 w-full scroll-mb-32 scroll-mt-16 rounded-control border bg-surface px-3 text-base md:min-h-10",
              missing ? "border-warning-fg" : "border-border-strong",
            )}
          >
            <option value="">{empty}</option>
            {optionEls}
          </select>
        </>
      )}
    </li>
  );
});
