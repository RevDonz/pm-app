"use client";

import { datesText, type Velocity } from "@/lib/analytics";
import { metricUnit } from "@/lib/cycles";
import { formatNumber } from "@/lib/number";
import { ChartCard } from "./ChartCard";
import { ColumnPlot } from "./ColumnPlot";

/** What the latest ended cycles committed to and completed, with the average completed (spec §5.5, G12). */
export function VelocityChart({ velocity, filtered, height, className }: { velocity: Velocity; /** A filter is on: it does not change these numbers (R10). */ filtered: boolean; height: number; className?: string }) {
  const { cycles, average_last_3: average } = velocity;
  const unit = metricUnit(velocity.metric);
  const last = cycles.at(-1);
  const averageText = average === null ? "" : `Rata-rata ${Math.min(3, cycles.length)} siklus terakhir: ${formatNumber(average)} ${unit}`;
  const summary = last ? `${last.name}: direncanakan ${formatNumber(last.committed)} ${unit}, selesai ${formatNumber(last.completed)} ${unit}. ${averageText && `${averageText}.`}` : "";
  const groups = cycles.map((c) => ({ key: c.id, tick: c.name, title: `${c.name} (${datesText(c.start_date, c.end_date)})`, values: [c.committed, c.completed] }));
  return (
    <ChartCard
      title="Velocity siklus"
      summary={summary}
      notes={["Dibatalkan tidak dihitung selesai.", filtered && "Velocity tidak terpengaruh filter."]}
      empty={cycles.length === 0 ? "Velocity muncul setelah siklus pertama berakhir." : null}
      table={{
        caption: `Velocity siklus, dalam ${unit}`,
        columns: ["Siklus", "Direncanakan", "Selesai"],
        rows: [...groups.map((g) => ({ key: g.key, cells: [g.title, ...g.values] })), ...(average === null ? [] : [{ key: "average", cells: [`Rata-rata ${Math.min(3, cycles.length)} siklus terakhir`, null, average] }])],
      }}
      className={className}
    >
      <ColumnPlot
        label={`Grafik Velocity siklus. ${summary}`}
        groups={groups}
        series={[
          { name: "Direncanakan", unit: "direncanakan", token: "var(--chart-1)" },
          { name: "Selesai", unit: "selesai", token: "var(--chart-2)" },
        ]}
        reference={average === null ? undefined : { value: average, label: averageText }}
        names
        height={height}
      />
    </ChartCard>
  );
}
