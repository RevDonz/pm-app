import type { CSSProperties } from "react";
import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/Skeleton";
import { DEFAULT_SHEET_COLUMNS, SHEET_COLUMN, sheetTemplate, type SheetColumnId } from "./columns";
import { frozenClass } from "./SheetRow";
import { SHEET_VARS } from "./SheetView";

/** Tabel while the project loads: the header with the user's columns, the quick add's row and 12 grey rows (spec §5.2). */
export function SheetSkeleton({ columns = DEFAULT_SHEET_COLUMNS, readOnly = false }: { columns?: readonly SheetColumnId[]; readOnly?: boolean }) {
  const { template, minWidth } = sheetTemplate(columns);
  return (
    <div role="status" aria-label="Memuat tabel" className={cn(SHEET_VARS, "relative overflow-hidden rounded-card border border-border bg-surface")} style={{ "--sheet-columns": template } as CSSProperties}>
      <div aria-hidden style={{ minWidth }}>
        <div className="grid h-11 bg-surface text-xs font-semibold uppercase tracking-wide text-muted [grid-template-columns:var(--sheet-columns)] md:h-10">
          {columns.map((id) => (
            <div key={id} className={cn("flex min-w-0 items-center whitespace-nowrap border-b border-border px-2 md:px-3", frozenClass(id))}>
              <span className="truncate">{SHEET_COLUMN[id].label}</span>
            </div>
          ))}
        </div>
        {!readOnly && <div className="h-14 border-b border-border md:h-12" />}
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} data-skeleton-row="" className="grid h-11 bg-surface [grid-template-columns:var(--sheet-columns)] md:h-10">
            {columns.map((id) => (
              <div key={id} className={cn("flex min-w-0 items-center border-b border-border px-2 md:px-3", frozenClass(id))}>
                <Skeleton className={cn("h-4 rounded-control", id === "title" ? (i % 3 === 0 ? "w-4/5" : i % 3 === 1 ? "w-3/5" : "w-2/3") : "w-16 max-w-full")} />
              </div>
            ))}
          </div>
        ))}
      </div>
      <span className="sr-only">Memuat tabel…</span>
    </div>
  );
}
