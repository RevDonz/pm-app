"use client";

import { useId, useState, type ReactNode } from "react";
import { cn } from "@/components/ui/cn";
import { DataTable, type TableData } from "./DataTable";

export interface ChartCardProps {
  title: string;
  /** What the chart says, in one line above it. */
  summary: string;
  /** Small print under the chart. */
  notes?: (string | null | false)[];
  /** There is nothing to draw: this text instead of the summary, the chart and the table. */
  empty?: string | null;
  /** The table still has something to say while the chart is empty. */
  keepTable?: boolean;
  table: TableData;
  className?: string;
  children: ReactNode;
}

export const CHART_CARD = "flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4";
/** Only for a chart about the range; one about now says what there is none of. */
export const NO_DATA = "Belum ada data untuk rentang ini.";

/** One chart of the Analitik page: title, summary, the chart or its numbers as a table. */
export function ChartCard({ title, summary, notes = [], empty, keepTable = false, table, className, children }: ChartCardProps) {
  const id = useId();
  const [asTable, setAsTable] = useState(false);
  const hasTable = !empty || keepTable;
  const shown = notes.filter((n): n is string => !!n);
  return (
    <section aria-labelledby={id} className={cn(CHART_CARD, className)}>
      <div className="flex flex-col gap-0.5">
        <h3 id={id} className="text-base font-semibold text-text">
          {title}
        </h3>
        {!empty && <p className="text-sm text-muted">{summary}</p>}
      </div>
      {hasTable && asTable ? (
        <DataTable {...table} />
      ) : empty ? (
        <p className="flex min-h-32 flex-1 items-center justify-center rounded-control border border-dashed border-border px-4 py-6 text-center text-sm text-muted">{empty}</p>
      ) : (
        children
      )}
      {hasTable && (
        <div className="mt-auto flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
          <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted">
            {shown.map((n) => (
              <p key={n}>{n}</p>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setAsTable((t) => !t)}
            className="-mx-2 ml-auto inline-flex min-h-11 items-center rounded-control px-2 text-sm font-semibold text-accent-text hover:underline md:min-h-8"
          >
            {asTable ? "Lihat sebagai grafik" : "Lihat sebagai tabel"}
            {/* Five of these on the page. */}
            <span className="sr-only">: {title}</span>
          </button>
        </div>
      )}
    </section>
  );
}
