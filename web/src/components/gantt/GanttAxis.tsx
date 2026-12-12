import { memo, useMemo } from "react";
import { cn } from "@/components/ui/cn";
import { axisTicks, dayNumber, firstMonday, firstSaturday, PX_PER_DAY, type GanttZoom } from "@/lib/gantt";

/** The second line of the header: Hari has the weekday over the number. */
const LINE: Record<GanttZoom, number> = { day: 34, week: 22, month: 22 };
/** The header: months (22 px), the second line, and an 18 px strip that holds "Hari ini", so it never covers a date. */
export const ganttHeader = (zoom: GanttZoom) => 22 + LINE[zoom] + 18;

export interface AxisProps {
  rangeStart: string;
  rangeEnd: string;
  zoom: GanttZoom;
  /** The drawn window in px: only its ticks are in the DOM. */
  left: number;
  right: number;
}

/** The middle of today. */
const todayX = (today: string, start: string, zoom: GanttZoom) => (dayNumber(today) - dayNumber(start) + 0.5) * PX_PER_DAY[zoom];

/** The timeline's header (spec §5.4): days, weeks (their Monday) or months. Not read out: every bar's name has its dates. */
export const GanttAxis = memo(function GanttAxis({ rangeStart, rangeEnd, zoom, left, right, today }: AxisProps & { today: string }) {
  const { top, bottom } = useMemo(() => axisTicks({ start: rangeStart, end: rangeEnd }, zoom, { left, right }), [rangeStart, rangeEnd, zoom, left, right]);
  return (
    <div aria-hidden data-gantt-axis="" className="relative min-w-0 flex-1 select-none overflow-x-clip border-b border-border bg-surface text-xs">
      {top.map((t) => (
        <div key={t.date} style={{ left: t.x, width: t.w }} className="absolute top-0 h-[22px] overflow-x-clip border-l border-border pt-1">
          {/* The month (or year) at the left edge keeps its name in sight. */}
          <span className="sticky left-[calc(var(--gantt-panel)_+_8px)] mx-2 inline-block whitespace-nowrap font-semibold leading-4 text-text">{t.label}</span>
        </div>
      ))}
      {bottom.map((t) => (
        <div
          key={t.date}
          data-tick={t.date}
          style={{ left: t.x, width: t.w, height: LINE[zoom] }}
          className={cn("absolute top-[22px] overflow-x-clip whitespace-nowrap border-l border-border text-muted", zoom === "day" ? "flex flex-col items-center justify-center text-[11px] leading-[14px]" : "pl-2 leading-[22px]")}
        >
          {t.sub && <span>{t.sub}</span>}
          <span className={cn(zoom === "day" && "min-w-5 rounded-chip text-center font-semibold", zoom === "day" && (t.date === today ? "bg-accent-text text-on-accent" : "text-text"))}>{t.label}</span>
        </div>
      ))}
      <span data-gantt-today-label="" style={{ left: todayX(today, rangeStart, zoom) }} className="absolute bottom-0 -translate-x-1/2 whitespace-nowrap rounded-t-[4px] bg-accent-text px-1.5 text-[11px] font-semibold leading-4 text-on-accent">
        Hari ini
      </span>
    </div>
  );
});

/** Behind the rows: weekends (Hari and Minggu), a line per week or month, and the line of today (WIB). */
export const GanttBackdrop = memo(function GanttBackdrop({ rangeStart, rangeEnd, zoom, left, right, today }: AxisProps & { today: string }) {
  const px = PX_PER_DAY[zoom];
  const months = useMemo(() => (zoom === "month" ? axisTicks({ start: rangeStart, end: rangeEnd }, zoom, { left, right }).bottom : []), [rangeStart, rangeEnd, zoom, left, right]);
  const week = 7 * px;
  return (
    <div
      aria-hidden
      data-gantt-backdrop=""
      className="pointer-events-none absolute inset-y-0 left-[var(--gantt-panel)] right-0 overflow-clip"
      style={
        zoom === "month"
          ? undefined
          : {
              // Two repeating gradients instead of hundreds of elements.
              backgroundImage: `linear-gradient(to right, var(--border) 1px, transparent 1px), linear-gradient(to right, var(--surface-muted) ${2 * px}px, transparent ${2 * px}px)`,
              backgroundSize: `${week}px 100%`,
              backgroundPosition: `${firstMonday(rangeStart) * px}px 0, ${firstSaturday(rangeStart) * px}px 0`,
            }
      }
    >
      {months.map((t) => (
        <div key={t.date} style={{ left: t.x }} className="absolute inset-y-0 w-px bg-border" />
      ))}
      <div data-gantt-today="" data-date={today} style={{ left: todayX(today, rangeStart, zoom) - 1 }} className="absolute inset-y-0 w-0.5 bg-accent" />
    </div>
  );
});
