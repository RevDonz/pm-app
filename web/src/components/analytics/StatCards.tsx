import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/number";

export interface StatGroup {
  /** What the numbers of the group are about, above them: "Saat ini, di papan", "90 hari terakhir, termasuk arsip". */
  caption: string;
  stats: { label: string; value: number }[];
}

/** Terbuka and Lewat tenggat. */
export const NOW_CAPTION = "Saat ini, di papan";
/** Dibuat, Selesai and Dibatalkan: "90 hari terakhir, termasuk arsip". */
export const withArchive = (range: string) => `${range}, termasuk arsip`;

/** The headline numbers, in groups that say whether they are about now or about the range (spec §5.5). */
export function StatCards({ groups }: { groups: StatGroup[] }) {
  const total = groups.reduce((n, g) => n + g.stats.length, 0);
  return (
    <div className={cn("grid grid-cols-1 gap-4", total === 5 ? "lg:grid-cols-5 lg:gap-6" : "md:grid-cols-4 md:gap-6")}>
      {groups.map((g) => (
        <section key={g.caption} aria-label={`${g.stats.map((s) => s.label).join(", ")}: ${g.caption}`} className={cn("flex flex-col gap-1.5", total === 5 ? (g.stats.length === 3 ? "lg:col-span-3" : "lg:col-span-2") : "md:col-span-2")}>
          <p className="text-xs font-semibold text-muted">{g.caption}</p>
          <dl className={cn("grid gap-3", g.stats.length === 3 ? "grid-cols-3" : "grid-cols-2")}>
            {g.stats.map((s) => (
              <div key={s.label} className="flex min-w-0 flex-col rounded-card border border-border bg-surface px-3 py-3 lg:px-4">
                <dt className="truncate text-sm text-muted">{s.label}</dt>
                <dd className="text-2xl font-bold text-text">{formatNumber(s.value)}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
