"use client";

import { useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import { RANGE_PRESETS, rangeCaption, type AnalyticsBucket, type AnalyticsRange } from "@/lib/analytics";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { CustomRangeDialog } from "./CustomRangeDialog";

const segment = (on: boolean) =>
  cn(
    "inline-flex min-h-11 items-center justify-center whitespace-nowrap rounded-control px-3 text-sm font-semibold md:min-h-8",
    on ? "bg-accent/15 text-accent-text ring-1 ring-inset ring-accent" : "text-muted hover:text-text",
  );
const GROUP = "inline-flex shrink-0 rounded-control border border-border bg-surface p-0.5";

export interface RangeControlProps {
  range: AnalyticsRange;
  onRange: (next: { preset: string } | { from: string; to: string }) => void;
  /** The bucket in use and its setter; without them there is no choice of bucket (Analitik semua proyek). */
  bucket?: AnalyticsBucket;
  onBucket?: (b: AnalyticsBucket) => void;
}

/** The range of the numbers: the presets side by side from 1024 px, one select below that (44 px on phones), and "Per hari | Per minggu". */
export function RangeControl({ range, onRange, bucket, onBucket }: RangeControlProps) {
  const wide = useMediaQuery("(min-width: 1024px)");
  const [picking, setPicking] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const custom = range.preset === "custom";
  const pick = (el: HTMLElement) => {
    opener.current = el;
    setPicking(true);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {wide ? (
        <div role="group" aria-label="Rentang" className={GROUP}>
          {RANGE_PRESETS.map((p) => (
            <button key={p.id} type="button" aria-pressed={range.preset === p.id} onClick={() => onRange({ preset: p.id })} className={segment(range.preset === p.id)}>
              {p.label}
            </button>
          ))}
          <button type="button" aria-haspopup="dialog" aria-pressed={custom} aria-label={custom ? `${rangeCaption(range)}, pilih tanggal…` : undefined} onClick={(e) => pick(e.currentTarget)} className={segment(custom)}>
            {custom ? rangeCaption(range) : "Pilih tanggal…"}
          </button>
        </div>
      ) : (
        <select
          aria-label="Rentang"
          value={range.preset}
          onChange={(e) => (e.target.value === "pick" ? pick(e.currentTarget) : onRange({ preset: e.target.value }))}
          className="min-h-11 min-w-0 flex-1 rounded-control border border-border-strong bg-surface px-3 text-base text-text md:min-h-9 md:flex-none md:text-sm"
        >
          {RANGE_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
          {custom && (
            <option value="custom" disabled>
              {rangeCaption(range)}
            </option>
          )}
          <option value="pick">Pilih tanggal…</option>
        </select>
      )}
      {bucket && onBucket && (
        <div role="group" aria-label="Kelompokkan" className={GROUP}>
          {(["day", "week"] as const).map((b) => (
            <button key={b} type="button" aria-pressed={bucket === b} onClick={() => onBucket(b)} className={segment(bucket === b)}>
              {b === "day" ? "Per hari" : "Per minggu"}
            </button>
          ))}
        </div>
      )}
      <CustomRangeDialog
        open={picking}
        onClose={() => setPicking(false)}
        from={range.from}
        to={range.to}
        onApply={(from, to) => onRange({ from, to })}
        returnFocus={() => opener.current?.focus()}
      />
    </div>
  );
}
