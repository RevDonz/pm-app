"use client";

import { useId, useState } from "react";
import { DUE_PRESET_NAME, DUE_PRESETS, isDate, START_PRESET_NAME, START_PRESETS, type DateFilter } from "@/lib/filter";
import { cn } from "@/components/ui/cn";

type Mode = "" | "range" | string;

/** What the radios show for a filter: a preset, "range" (a from or a to), or "" (Semua). */
function modeOf(d: DateFilter | undefined): Mode {
  if (d?.preset) return d.preset;
  return d?.from || d?.to ? "range" : "";
}

const keyOf = (d: DateFilter | undefined) => `${d?.preset ?? ""}|${d?.from ?? ""}|${d?.to ?? ""}`;

export interface DateFilterFieldProps {
  /** "due" offers Terlambat; "start" does not (the api rejects an overdue start). */
  field: "due" | "start";
  /** The fieldset's legend: "Tenggat" or "Tanggal mulai". */
  legend: string;
  value: DateFilter | undefined;
  /** A preset, a valid range (one side may be empty), or undefined (no filter). */
  onChange: (value: DateFilter | undefined) => void;
  /** Phone sheet: 44 px rows and 16 px text. */
  large?: boolean;
}

/**
 * Tenggat / Tanggal mulai (spec §5.9): "Semua", the presets, or "Rentang
 * tanggal" with two WIB dates (one may stay empty). Only forms the api accepts
 * are written: a range whose end is before its start stays a draft with an
 * error until it is fixed.
 */
export function DateFilterField({ field, legend, value, onChange, large = false }: DateFilterFieldProps) {
  const id = useId();
  const presets = field === "due" ? DUE_PRESETS : START_PRESETS;
  const names: Record<string, string> = field === "due" ? DUE_PRESET_NAME : START_PRESET_NAME;
  // The radios and the two dates keep a draft: "Rentang tanggal" with no date yet filters nothing, and a
  // reversed range is not written. An outside change (a chip removed, Hapus filter) replaces the draft.
  const [seen, setSeen] = useState(keyOf(value));
  const [mode, setMode] = useState<Mode>(modeOf(value));
  const [from, setFrom] = useState(value?.from ?? "");
  const [to, setTo] = useState(value?.to ?? "");
  if (keyOf(value) !== seen) {
    setSeen(keyOf(value));
    // The echo of what the draft writes keeps the draft; anything else replaces it.
    const ours = mode === "range" ? rangeOf(from, to) : mode ? { preset: mode } : undefined;
    if (keyOf(value) !== keyOf(ours)) {
      setMode(modeOf(value));
      setFrom(value?.from ?? "");
      setTo(value?.to ?? "");
    }
  }
  const reversed = isDate(from) && isDate(to) && from > to;

  const pick = (m: Mode) => {
    setMode(m);
    if (m === "") onChange(undefined);
    else if (m === "range") onChange(reversed ? undefined : rangeOf(from, to));
    else onChange({ preset: m });
  };
  const setDate = (side: "from" | "to", v: string) => {
    const f = side === "from" ? v : from;
    const t = side === "to" ? v : to;
    if (side === "from") setFrom(v);
    else setTo(v);
    if (isDate(f) && isDate(t) && f > t) return; // shown as an error; the last valid range stays
    onChange(rangeOf(f, t));
  };

  const row = cn("flex cursor-pointer items-center gap-3 rounded-control px-1 hover:bg-bg", large ? "min-h-11 text-base" : "min-h-9 text-sm");
  const radio = cn("shrink-0 accent-[var(--accent)]", large ? "size-5" : "size-4");
  const options: [Mode, string][] = [["", "Semua"], ...presets.map((p): [Mode, string] => [p, names[p]]), ["range", "Rentang tanggal"]];
  const errorId = `${id}-error`;
  return (
    <fieldset className="flex flex-col gap-0.5">
      <legend className="mb-1 text-sm font-semibold text-muted">{legend}</legend>
      <div className="grid grid-cols-2 gap-x-3">
        {options.map(([m, label]) => (
          <label key={m || "all"} className={cn(row, (m === "range" || m === "none") && "col-span-2")}>
            <input type="radio" name={`${id}-mode`} checked={mode === m} onChange={() => pick(m)} className={radio} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {mode === "range" && (
        <div className="mt-1 grid grid-cols-2 gap-2 pl-1">
          <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
            Dari
            <input
              type="date"
              aria-label={`${legend} dari`}
              value={from}
              max={isDate(to) ? to : undefined}
              aria-invalid={reversed || undefined}
              aria-describedby={reversed ? errorId : undefined}
              onChange={(e) => setDate("from", e.target.value)}
              className={cn(
                "w-full rounded-control border border-border-strong bg-surface px-2 font-normal text-text",
                large ? "min-h-11 text-base" : "min-h-9 text-sm",
              )}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-muted">
            Sampai
            <input
              type="date"
              aria-label={`${legend} sampai`}
              value={to}
              min={isDate(from) ? from : undefined}
              aria-invalid={reversed || undefined}
              aria-describedby={reversed ? errorId : undefined}
              onChange={(e) => setDate("to", e.target.value)}
              className={cn(
                "w-full rounded-control border border-border-strong bg-surface px-2 font-normal text-text",
                large ? "min-h-11 text-base" : "min-h-9 text-sm",
              )}
            />
          </label>
          {reversed && (
            <p id={errorId} role="alert" className="col-span-2 text-sm font-semibold text-danger">
              Tanggal akhir tidak boleh sebelum tanggal awal.
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}

/** A range with only the sides that are dates; undefined when neither is. */
function rangeOf(from: string, to: string): DateFilter | undefined {
  const out: DateFilter = {};
  if (isDate(from)) out.from = from;
  if (isDate(to)) out.to = to;
  return out.from || out.to ? out : undefined;
}
