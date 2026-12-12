"use client";

import { bucketText, type AnalyticsBucket, type AnalyticsRange, type SeriesPoint } from "@/lib/analytics";
import { formatNumber } from "@/lib/number";
import { formatDayMonth } from "@/lib/wib";
import { ChartCard, NO_DATA } from "./ChartCard";
import { ColumnPlot } from "./ColumnPlot";

const TITLE = "Dibuat vs selesai";

/** Dibuat and Selesai per day or week as paired columns, Dibatalkan as a thin line (spec §5.5). */
export function CreatedDoneChart({
  points,
  range,
  bucket,
  today,
  caption,
  height,
  className,
}: {
  points: SeriesPoint[];
  range: AnalyticsRange;
  bucket: AnalyticsBucket;
  /** A bucket that starts after it has no numbers yet. */
  today: string;
  /** "90 hari terakhir" */
  caption: string;
  height: number;
  className?: string;
}) {
  const sum = (k: "created" | "done" | "cancelled") => points.reduce((n, p) => n + p[k], 0);
  const [created, done, cancelled] = [sum("created"), sum("done"), sum("cancelled")];
  const groups = points.map((p) => ({
    key: p.start,
    tick: formatDayMonth(p.start),
    title: bucketText(p.start, bucket, range),
    values: p.start > today ? [null, null, null] : [p.created, p.done, p.cancelled],
  }));
  const summary = `${caption}: ${formatNumber(created)} dibuat, ${formatNumber(done)} selesai, ${formatNumber(cancelled)} dibatalkan.`;
  return (
    <ChartCard
      title={TITLE}
      summary={summary}
      notes={["Task yang dibuka lagi lalu selesai lagi dihitung dua kali."]}
      empty={created + done + cancelled === 0 ? NO_DATA : null}
      table={{
        caption: `${TITLE} ${bucket === "day" ? "per hari" : "per minggu"}, ${caption}`,
        columns: [bucket === "day" ? "Hari" : "Minggu", "Dibuat", "Selesai", "Dibatalkan"],
        rows: groups.map((g) => ({ key: g.key, cells: [g.title, ...g.values] })),
      }}
      className={className}
    >
      <ColumnPlot
        label={`Grafik ${TITLE}. ${summary}`}
        groups={groups}
        series={[
          { name: "Dibuat", unit: "dibuat", token: "var(--chart-1)" },
          { name: "Selesai", unit: "selesai", token: "var(--chart-2)" },
          { name: "Dibatalkan", unit: "dibatalkan", token: "var(--chart-3)" },
        ]}
        height={height}
      />
    </ChartCard>
  );
}
