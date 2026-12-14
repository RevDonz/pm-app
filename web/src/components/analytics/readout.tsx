"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/components/ui/cn";

/**
 * The readout of a chart with `n` marks (the BurndownChart pattern): focus shows the mark at `start`, ←/→
 * (↑/↓, Home, End) move it, Esc hides it; a pointer or a tap picks one.
 */
export function useReadout(n: number, start: number) {
  const [active, setActive] = useState<number | null>(null);
  const focused = useRef(false);
  // Fewer marks than before (another filter): the readout stays inside.
  const at = active === null || n === 0 ? null : Math.min(active, n - 1);
  return {
    at,
    pick: setActive,
    /** A mouse leaving clears it; a finger lifting also "leaves" and keeps it, and so does the keyboard's. */
    leave: (pointerType: string) => {
      if (pointerType === "mouse" && !focused.current) setActive(null);
    },
    focusProps: {
      tabIndex: 0,
      onFocus: () => {
        focused.current = true;
        setActive((a) => a ?? start);
      },
      onBlur: () => {
        focused.current = false;
        setActive(null);
      },
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const cur = at ?? start;
        let next: number | null = cur;
        if (e.key === "ArrowRight" || e.key === "ArrowDown") next = Math.min(cur + 1, n - 1);
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = Math.max(cur - 1, 0);
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = n - 1;
        else if (e.key === "Escape") next = null;
        else return;
        e.preventDefault();
        setActive(next);
      },
    },
  };
}

export const CHART_FOCUS = "rounded-control outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** How a series is drawn: its key in the legend and the readout has the same form. */
export type Mark = "bar" | "line" | "dash";

export function SeriesKey({ mark, token }: { mark: Mark; token: string }) {
  if (mark === "bar") return <span aria-hidden className="size-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: token }} />;
  return <span aria-hidden className={cn("w-4 shrink-0 border-t-2", mark === "dash" && "border-dashed")} style={{ borderColor: token }} />;
}

export interface ReadoutLine {
  value: string;
  label: string;
  mark?: Mark;
  token?: string;
}

const HALF = 96;

/** The box above a mark: what it is, then each value (strong) with its name. `x` and `width` in the chart's own pixels. */
export function ChartTooltip({ x, y = 0, width, title, lines }: { x: number; y?: number; width: number; title: string; lines: ReadoutLine[] }) {
  return (
    <div
      data-chart-tooltip=""
      aria-hidden="true"
      className="pointer-events-none absolute z-10 w-max max-w-48 -translate-x-1/2 -translate-y-full rounded-control border border-border bg-surface px-2.5 py-1.5 text-xs text-text shadow-card"
      style={{ left: Math.min(Math.max(x, HALF), Math.max(width - HALF, HALF)), top: y }}
    >
      <p className="break-words text-muted [overflow-wrap:anywhere]">{title}</p>
      {lines.map((l) => (
        <p key={l.label} className="flex items-center gap-1.5">
          {l.mark && l.token && <SeriesKey mark={l.mark} token={l.token} />}
          {l.value && <span className="text-sm font-semibold tabular-nums">{l.value}</span>}
          <span className="text-muted">{l.label}</span>
        </p>
      ))}
    </div>
  );
}

export function ReadoutLive({ text }: { text: string }) {
  return (
    <p aria-live="polite" data-chart-live="" className="sr-only">
      {text}
    </p>
  );
}
