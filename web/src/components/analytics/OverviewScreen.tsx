"use client";

import { ArrowDown, ArrowUp, ArrowUpDown, BarChart3 } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { cn } from "@/components/ui/cn";
import { EmptyState } from "@/components/ui/EmptyState";
import { rangeCaption, rangeFromSearch, rangeToSearch, useOverviewAnalytics, type OverviewProject } from "@/lib/analytics";
import { searchString } from "@/lib/filter";
import { formatNumber } from "@/lib/number";
import { useTodayWIB } from "@/lib/useNow";
import { OverviewSkeleton } from "./AnalyticsSkeleton";
import { RangeControl } from "./RangeControl";
import { AnalyticsHeading, ReportFrame, Updated } from "./states";
import { NOW_CAPTION, StatCards, withArchive } from "./StatCards";

type SortKey = "name" | "open" | "overdue" | "created" | "done";
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "name", label: "Proyek" },
  { key: "open", label: "Terbuka" },
  { key: "overdue", label: "Lewat tenggat" },
  { key: "created", label: "Dibuat" },
  { key: "done", label: "Selesai" },
];

/** /analytics (spec §5.5): the totals and one row per project the user can see, each a link to its own Analitik. */
export function OverviewScreen() {
  const params = useSearchParams();
  const pathname = usePathname();
  const today = useTodayWIB();
  const searchKey = params.toString();
  const range = useMemo(() => rangeFromSearch(new URLSearchParams(searchKey), today), [searchKey, today]);
  const query = useOverviewAnalytics(range);
  // A project opens with the range the toolbar shows here.
  const rangeQuery = rangeToSearch(new URLSearchParams(), range.preset === "custom" ? { from: range.from, to: range.to } : { preset: range.preset }).toString();
  return (
    <div className="flex flex-col gap-4">
      <AnalyticsHeading level={1} title="Analitik semua proyek" subtitle="Hanya proyek yang bisa Anda lihat.">
        <Updated query={query} />
      </AnalyticsHeading>
      <RangeControl
        range={range}
        onRange={(next) => {
          const qs = searchString(rangeToSearch(new URLSearchParams(window.location.search), next));
          window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
        }}
      />
      <ReportFrame query={query} skeleton={<OverviewSkeleton />}>
        {({ report, range: shown }) =>
          report.projects.length === 0 ? (
            <EmptyState role="status" icon={BarChart3} text="Belum ada proyek yang bisa Anda lihat." />
          ) : (
            <>
              <StatCards
                groups={[
                  { caption: NOW_CAPTION, stats: [{ label: "Terbuka", value: report.totals.open }, { label: "Lewat tenggat", value: report.totals.overdue }] },
                  { caption: withArchive(rangeCaption(shown)), stats: [{ label: "Dibuat", value: report.totals.created }, { label: "Selesai", value: report.totals.done }] },
                ]}
              />
              <div className="flex flex-col gap-1.5">
                <p className="text-sm text-muted">{`Terbuka dan Lewat tenggat: saat ini. Dibuat dan Selesai: ${rangeCaption(shown)}.`}</p>
                <ProjectTable projects={report.projects} rangeQuery={rangeQuery} />
              </div>
            </>
          )
        }
      </ReportFrame>
    </div>
  );
}

function ProjectTable({ projects, rangeQuery }: { projects: OverviewProject[]; rangeQuery: string }) {
  // The api's own order is most open first.
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "open", desc: true });
  const rows = useMemo(() => {
    const { key, desc } = sort;
    const byName = (a: OverviewProject, b: OverviewProject) => a.name.localeCompare(b.name, "id") || a.key.localeCompare(b.key);
    const by = (a: OverviewProject, b: OverviewProject) => (key === "name" ? byName(a, b) : a[key] - b[key]);
    return [...projects].sort((a, b) => (desc ? -1 : 1) * by(a, b) || byName(a, b));
  }, [projects, sort]);
  const frozen = "sticky left-0 z-[1] bg-inherit max-md:border-r max-md:border-r-border";
  return (
    <div className="overflow-x-auto rounded-card border border-border bg-surface [container-type:inline-size]">
      <table className="w-full min-w-[34rem] border-separate border-spacing-0 text-left text-sm">
        <caption className="sr-only">Angka per proyek</caption>
        <thead>
          <tr className="bg-surface">
            {COLUMNS.map(({ key, label }) => {
              const on = sort.key === key;
              const Icon = !on ? ArrowUpDown : sort.desc ? ArrowDown : ArrowUp;
              return (
                <th key={key} scope="col" aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"} className={cn("border-b border-border p-0", key === "name" && frozen)}>
                  <button
                    type="button"
                    // A name reads best from A, a number from the most.
                    onClick={() => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "name" }))}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-1 whitespace-nowrap px-3 text-xs font-semibold uppercase tracking-wide hover:text-text md:min-h-10",
                      key !== "name" && "justify-end",
                      on ? "text-text" : "text-muted",
                    )}
                  >
                    {label}
                    <Icon aria-hidden className={cn("size-3 shrink-0", !on && "opacity-50")} />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {rows.map((p) => (
            <tr key={p.id} data-project={p.key} className="bg-surface hover:bg-bg [&>*]:border-b [&>*]:border-border last:[&>*]:border-b-0">
              <th scope="row" className={cn("p-0 font-normal", frozen)}>
                {/* Its ::after reaches over the visible width of the row (100cqw): the whole row is the link, and stays a table row. */}
                <Link
                  href={`/p/${encodeURIComponent(p.key)}/analytics${rangeQuery && `?${rangeQuery}`}`}
                  className="flex min-h-11 items-center gap-2 px-3 py-2 font-semibold text-text after:absolute after:left-0 after:top-0 after:h-full after:w-[100cqw] hover:underline max-md:w-36"
                >
                  <span aria-hidden className="w-5 shrink-0 text-center">
                    {p.emoji}
                  </span>
                  <span className="min-w-0 md:truncate max-md:line-clamp-2 max-md:[overflow-wrap:anywhere]" title={p.name}>
                    {p.name}
                  </span>
                  <span className="shrink-0 text-xs font-semibold text-muted max-md:hidden">{p.key}</span>
                </Link>
              </th>
              {([p.open, p.overdue, p.created, p.done] as const).map((v, i) => (
                <td key={i} className="px-3 py-2 text-right">
                  {formatNumber(v)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
