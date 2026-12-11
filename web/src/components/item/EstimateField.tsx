"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import type { Item } from "@/lib/types";
import { cn } from "@/components/ui/cn";
import type { FieldName } from "./useItemPatch";

/** The chips (spec §5.2); any other whole number 0–100 goes through "Lainnya…". */
export const ESTIMATE_CHOICES = [1, 2, 3, 5, 8, 13] as const;
export const ESTIMATE_ERROR = "Estimasi harus angka 0–100.";

export interface EstimateFieldProps {
  value: number | null | undefined;
  save: (field: FieldName, body: Record<string, unknown>, optimistic: Partial<Item>) => Promise<boolean>;
  /** The server's answer (invalid_estimate) or a save failure. */
  error?: string;
  disabled: boolean;
}

/** "3" → 3; anything but a whole number 0–100 → null. */
export function parseEstimate(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  return n <= 100 ? n : null;
}

const chip = cn(
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded-control border px-3 text-base font-semibold tabular-nums md:min-h-9 md:min-w-9",
  "transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60",
);
const off = "border-border-strong bg-surface text-text hover:bg-bg";
const on = "border-accent-text bg-accent-text text-on-accent";

/**
 * "Estimasi": story points as a radiogroup of chips (arrow keys move and save,
 * like any radio group), "Lainnya…" for any whole number 0–100 and
 * "Kosongkan". Each choice saves at once, optimistically.
 */
export function EstimateField({ value, save, error, disabled }: EstimateFieldProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const errId = `${id}-error`;
  const current = value ?? null;
  const custom = current !== null && !(ESTIMATE_CHOICES as readonly number[]).includes(current);
  const [other, setOther] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  // Roving tab stop: the checked chip, else the first.
  const tabStop = Math.max(0, ESTIMATE_CHOICES.findIndex((n) => n === current));

  const set = (n: number | null) => {
    if (n === current) return;
    void save("estimate_points", { estimate_points: n }, { estimate_points: n });
  };

  const onRadioKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    const to = e.key === "Home" ? 0 : e.key === "End" ? ESTIMATE_CHOICES.length - 1 : step ? (i + step + ESTIMATE_CHOICES.length) % ESTIMATE_CHOICES.length : -1;
    if (to < 0) return;
    e.preventDefault();
    refs.current[to]?.focus();
    set(ESTIMATE_CHOICES[to]);
  };

  const commitOther = () => {
    if (other === null) return;
    if (other.trim() === "") {
      setOther(null);
      setInvalid(null);
      return;
    }
    const n = parseEstimate(other);
    if (n === null) {
      setInvalid(ESTIMATE_ERROR);
      return;
    }
    setInvalid(null);
    setOther(null);
    set(n);
  };

  const shownError = invalid ?? error;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span id={labelId} className="text-sm font-semibold text-text">
        Estimasi
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-labelledby={labelId} aria-describedby={shownError ? errId : undefined} className="flex flex-wrap gap-1.5">
          {ESTIMATE_CHOICES.map((n, i) => {
            const checked = n === current;
            return (
              <button
                key={n}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={i === tabStop ? 0 : -1}
                disabled={disabled}
                onClick={() => set(n)}
                onKeyDown={(e) => onRadioKey(e, i)}
                className={cn(chip, checked ? on : off)}
              >
                {n}
              </button>
            );
          })}
        </div>
        {other === null ? (
          <button
            type="button"
            disabled={disabled}
            aria-pressed={custom}
            onClick={() => {
              setOther(custom ? String(current) : "");
              setInvalid(null);
            }}
            className={cn(chip, "font-medium", custom ? on : off)}
          >
            {custom ? `Lainnya: ${current}` : "Lainnya…"}
          </button>
        ) : (
          <span className="inline-flex items-center gap-2">
            <label htmlFor={`${id}-other`} className="sr-only">
              Estimasi lain (0–100)
            </label>
            <input
              id={`${id}-other`}
              type="number"
              inputMode="numeric"
              min={0}
              max={100}
              step={1}
              autoFocus
              value={other}
              disabled={disabled}
              placeholder="0–100"
              aria-invalid={invalid ? true : undefined}
              aria-describedby={shownError ? errId : undefined}
              data-esc-scope=""
              onChange={(e) => {
                setOther(e.target.value);
                setInvalid(null);
              }}
              onBlur={commitOther}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitOther();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setOther(null);
                  setInvalid(null);
                }
              }}
              className={cn(
                "min-h-11 w-24 rounded-control border bg-surface px-3 text-base text-text tabular-nums md:min-h-9",
                invalid ? "border-danger" : "border-border-strong",
              )}
            />
          </span>
        )}
        <button
          type="button"
          disabled={disabled || current === null}
          onClick={() => set(null)}
          className="inline-flex min-h-11 items-center rounded-control px-2 text-sm font-semibold text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text disabled:cursor-not-allowed disabled:opacity-50 md:min-h-9"
        >
          Kosongkan
        </button>
      </div>
      {shownError && (
        <p id={errId} role="alert" className="text-xs font-semibold text-danger">
          {shownError}
        </p>
      )}
    </div>
  );
}
