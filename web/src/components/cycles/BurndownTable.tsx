import { dayLabel, formatAmount, type Burndown } from "@/lib/burndownGeometry";
import { metricUnit } from "@/lib/cycles";

/** A day still to come: a dash on screen, "belum ada" for a screen reader. */
const dash = (
  <span className="text-muted">
    <span aria-hidden>–</span>
    <span className="sr-only">belum ada</span>
  </span>
);

/**
 * The burndown as a table (spec §5.7 "Lihat sebagai tabel"), also the chart's
 * accessible alternative: one row per day, Tanggal · Cakupan · Sisa · Ideal.
 * Days still to come have no numbers yet ("–"). Scrolls sideways on a phone.
 */
export function BurndownTable({ data, cycleName }: { data: Burndown; cycleName: string }) {
  return (
    <div tabIndex={0} role="region" aria-label="Tabel burndown" className="overflow-x-auto rounded-card border border-border bg-surface focus-visible:outline-2 focus-visible:outline-accent">
      <table className="w-full min-w-[20rem] border-collapse text-left text-sm">
        <caption className="px-3 pb-1 pt-3 text-left text-sm font-semibold text-text">
          Burndown {cycleName}, dalam {metricUnit(data.metric)}
        </caption>
        <thead>
          <tr className="border-b border-border text-xs font-semibold uppercase tracking-wide text-muted">
            <th scope="col" className="px-2 py-2 sm:px-3">
              Tanggal
            </th>
            <th scope="col" className="px-2 py-2 sm:px-3 text-right">
              Cakupan
            </th>
            <th scope="col" className="px-2 py-2 sm:px-3 text-right">
              Sisa
            </th>
            <th scope="col" className="px-2 py-2 sm:px-3 text-right">
              Ideal
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {data.days.map((d) => (
            <tr key={d.date} className="border-b border-border last:border-0">
              <th scope="row" className="whitespace-nowrap px-2 py-1.5 sm:px-3 font-normal">
                {dayLabel(d.date)}
              </th>
              <td className="px-2 py-1.5 sm:px-3 text-right">{d.scope ?? dash}</td>
              <td className="px-2 py-1.5 sm:px-3 text-right font-semibold">{d.remaining ?? dash}</td>
              <td className="px-2 py-1.5 sm:px-3 text-right text-muted">{formatAmount(d.ideal)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
