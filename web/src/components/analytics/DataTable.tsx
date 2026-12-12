import { Fragment, type ReactNode } from "react";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/number";

export interface TableData {
  caption: string;
  /** The first column names the row, the others are numbers. */
  columns: string[];
  /** null: there is no number (yet), which is not 0. */
  rows: { key: string; cells: (string | number | null)[] }[];
}

const missing = (
  <span className="text-muted">
    <span aria-hidden>–</span>
    <span className="sr-only">belum ada</span>
  </span>
);

const show = (v: string | number | null): ReactNode => (v === null ? missing : typeof v === "number" ? formatNumber(v) : v);

/** A chart's numbers as a table ("Lihat sebagai tabel"), also its accessible twin: every row, in a box that scrolls. */
export function DataTable({ caption, columns, rows }: TableData) {
  return (
    <div tabIndex={0} role="region" aria-label={`Tabel ${caption}`} className="max-h-96 overflow-auto rounded-control border border-border bg-surface focus-visible:outline-2 focus-visible:outline-accent">
      <table className="w-full border-separate border-spacing-0 text-left text-sm">
        <caption className="px-2 sm:px-3 pb-1 pt-3 text-left text-sm font-semibold text-text">{caption}</caption>
        <thead className="text-xs font-semibold uppercase tracking-wide text-muted max-sm:tracking-normal">
          <tr>
            {columns.map((c, i) => (
              <th key={c} scope="col" className={cn("sticky top-0 border-b border-border bg-surface px-2 py-2 sm:px-3", i > 0 && "text-right")}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {rows.map((r) => (
            <tr key={r.key} className="[&>*]:border-b [&>*]:border-border last:[&>*]:border-0">
              {r.cells.map((v, i) => (
                <Fragment key={i}>
                  {i === 0 ? (
                    <th scope="row" className="min-w-24 px-2 py-1.5 font-normal sm:px-3 [overflow-wrap:anywhere]">
                      {show(v)}
                    </th>
                  ) : (
                    <td className="px-2 py-1.5 text-right sm:px-3">{show(v)}</td>
                  )}
                </Fragment>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
