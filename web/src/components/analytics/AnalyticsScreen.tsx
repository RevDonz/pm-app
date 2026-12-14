"use client";

import { BarChart3, X } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useMemo } from "react";
import { FilterBar, NoFilterMatches } from "@/components/filter/FilterBar";
import { PhoneFilterBar } from "@/components/filter/FilterSheet";
import { useRouteProject } from "@/components/project/routeProject";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { useSavedViews } from "@/components/views/useSavedViews";
import { ViewsMenu } from "@/components/views/ViewsMenu";
import {
  bucketFromSearch,
  defaultBucket,
  isEmptyReport,
  rangeCaption,
  rangeFromSearch,
  rangeToSearch,
  topN,
  useProjectAnalytics,
  type AnalyticsBucket,
  type AnalyticsRange,
  type BarRow,
  type ProjectAnalytics,
} from "@/lib/analytics";
import { CATEGORY_TOKEN, isHatchedCategory, isMutedCategory } from "@/lib/categoryColor";
import { EMPTY_FILTER, FILTER_CATEGORIES, filterFromSearch, filterItems, nextFilterSearch, runningCycleId, searchString, type FilterUpdate, type MatchCtx } from "@/lib/filter";
import { formatNumber } from "@/lib/number";
import { CATEGORY_LABEL } from "@/lib/statuses";
import { useProject } from "@/lib/sync/useProject";
import type { Status } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useTodayWIB } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";
import { AnalyticsSkeleton, CHART_GRID } from "./AnalyticsSkeleton";
import { CreatedDoneChart } from "./CreatedDoneChart";
import { HBarChart } from "./HBarChart";
import { ProgressCard } from "./ProgressCard";
import { RangeControl } from "./RangeControl";
import { AnalyticsHeading, ReportFrame, Updated } from "./states";
import { NOW_CAPTION, StatCards, withArchive } from "./StatCards";
import { VelocityChart } from "./VelocityChart";

const TOP = 15;
const OTHER = "Lainnya";

/**
 * /p/[key]/analytics (spec §5.5): the project's numbers for a range, narrowed by the board's own filter and
 * saved views. Range, bucket and filter live in the URL. The numbers come from the api (archived tasks count in
 * the series); the project store only gives the filter its members, labels and cycles.
 */
export function AnalyticsScreen() {
  const project = useRouteProject();
  const state = useProject(project.id);
  const me = useUser();
  const params = useSearchParams();
  const pathname = usePathname();
  const narrow = useMediaQuery("(max-width: 767px)");
  const today = useTodayWIB();

  const searchKey = params.toString();
  const spec = useMemo(() => filterFromSearch(new URLSearchParams(searchKey)), [searchKey]);
  const range = useMemo(() => rangeFromSearch(new URLSearchParams(searchKey), today), [searchKey, today]);
  const asked = bucketFromSearch(params);
  const query = useProjectAnalytics(project.id, range, asked, spec);

  // Every write composes on the URL as it is now, not on the rendered one (see the Task page).
  const write = useCallback(
    (change: (cur: URLSearchParams) => URLSearchParams) => {
      const qs = searchString(change(new URLSearchParams(window.location.search)));
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const setFilter = useCallback((update: FilterUpdate) => write((cur) => nextFilterSearch(cur, update)), [write]);
  const setBucket = (b: AnalyticsBucket) =>
    write((cur) => {
      cur.set("bucket", b);
      return cur;
    });

  const cycles = useMemo(() => [...state.cycles.values()], [state.cycles]);
  const modules = useMemo(() => [...state.modules.values()], [state.modules]);
  const ctx = useMemo<MatchCtx>(
    () => ({ meId: me.id, today, currentCycleId: runningCycleId(state.cycles.values(), today), category: new Map(state.statuses.map((s) => [s.id, s.category])) }),
    [me.id, today, state.cycles, state.statuses],
  );
  const matching = useMemo(() => filterItems(state.items, spec, ctx).size, [state.items, spec, ctx]);
  const views = useSavedViews({
    projectId: project.id,
    meId: me.id,
    defaultLayout: narrow ? "list" : "board",
    archived: !!(state.project ?? project).archived_at,
    fase2: state.fase2,
    shared: state.views,
    searchKey,
    pathname,
    members: state.members,
    labels: state.labels,
    statuses: state.statuses,
    cycles,
    modules,
  });

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  const filter = {
    spec,
    onChange: setFilter,
    members: state.members,
    labels: state.labels,
    meId: me.id,
    shown: matching,
    fase2: state.fase2,
    statuses: state.statuses,
    cycles,
    modules,
    today,
  };
  return (
    <div className="flex flex-col gap-4">
      <AnalyticsHeading level={2} title="Analitik" subtitle="Ringkasan pekerjaan proyek ini. Task di Intake dan task yang dihapus tidak dihitung.">
        <Updated query={query} />
      </AnalyticsHeading>
      <div className="flex flex-col gap-2">
        <RangeControl range={range} onRange={(next) => write((cur) => rangeToSearch(cur, next))} bucket={asked ?? defaultBucket(range)} onBucket={setBucket} />
        {state.project === null ? (
          state.status !== "error" && <Skeleton className="h-11 w-full rounded-control md:h-9" />
        ) : narrow ? (
          <PhoneFilterBar {...filter} views={state.fase2 ? <ViewsMenu views={views} variant="sheet" canSave={false} /> : undefined} />
        ) : (
          <FilterBar {...filter} total={state.items.size} countNoun="task di papan" leading={state.fase2 ? <ViewsMenu views={views} canSave={false} /> : undefined} />
        )}
      </div>
      {views.notice && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          {views.notice}
          <button
            type="button"
            aria-label="Tutup pemberitahuan"
            onClick={views.dismissNotice}
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text max-md:size-11"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      )}
      <ReportFrame query={query} skeleton={<AnalyticsSkeleton />}>
        {({ report, range: shown, filtered }) => (
          <>
            {/* About the whole project, so it stays when the range or the filter leaves nothing else. */}
            {report.progress && <ProgressCard progress={report.progress} />}
            {/* `filtered`: what the numbers on screen were asked with, not what the toolbar says by now. */}
            {!isEmptyReport(report, filtered) ? (
              <Report report={report} range={shown} filtered={filtered} today={today} statuses={state.statuses} height={narrow ? 200 : 240} />
            ) : filtered ? (
              <NoFilterMatches onClear={() => setFilter(EMPTY_FILTER)} />
            ) : (
              <EmptyState role="status" icon={BarChart3} text="Belum ada task untuk dianalisis." />
            )}
          </>
        )}
      </ReportFrame>
    </div>
  );
}

/** "Terbanyak: Budi (12)." */
const most = (rows: BarRow[]) => `Terbanyak: ${rows[0].label} (${formatNumber(rows[0].value)}).`;

function Report({ report, range, filtered, today, statuses, height }: { report: ProjectAnalytics; range: AnalyticsRange; filtered: boolean; today: string; statuses: Status[]; height: number }) {
  const { totals } = report;
  const caption = rangeCaption(range);
  const open = `Saat ini: ${formatNumber(totals.open)} task terbuka.`;

  // The categories this project uses, in the order of the work; one without tasks is a true 0.
  const count = new Map(report.by_category.map((c) => [c.category, c.count]));
  const used = new Set(statuses.map((s) => s.category));
  const categories: BarRow[] = FILTER_CATEGORIES.filter((c) => count.get(c) || used.has(c)).map((c) => ({
    key: c,
    label: CATEGORY_LABEL[c],
    value: count.get(c) ?? 0,
    token: CATEGORY_TOKEN[c],
    muted: isMutedCategory(c),
    hatched: isHatchedCategory(c),
  }));
  const onBoard = categories.reduce((n, c) => n + c.value, 0);
  const largest = [...categories].sort((a, b) => b.value - a.value);

  const personRow = (a: ProjectAnalytics["by_assignee"][number]): BarRow => ({ key: a.user_id ?? "none", label: a.name, value: a.open, detail: a.open_points > 0 ? `${formatNumber(a.open_points)} poin` : undefined });
  // "Tanpa penerima" is not a person: never the most, never among the 15, always last.
  const assignees = [...report.by_assignee.filter((a) => a.user_id !== null), ...report.by_assignee.filter((a) => a.user_id === null)];
  const people = assignees.filter((a) => a.user_id !== null && a.open > 0).map(personRow);
  const unassigned = assignees.filter((a) => a.user_id === null && a.open > 0).map((a) => ({ ...personRow(a), token: "var(--cat-backlog)" }));
  const labels: BarRow[] = report.by_label.filter((l) => l.open > 0).map((l) => ({ key: l.label_id, label: l.name, value: l.open, dot: l.color }));

  return (
    <>
      <StatCards
        groups={[
          { caption: NOW_CAPTION, stats: [{ label: "Terbuka", value: totals.open }, { label: "Lewat tenggat", value: totals.overdue }] },
          { caption: withArchive(caption), stats: [{ label: "Dibuat", value: totals.created }, { label: "Selesai", value: totals.done }, { label: "Dibatalkan", value: totals.cancelled }] },
        ]}
      />
      <div className={CHART_GRID}>
        <HBarChart
          title="Task per kategori"
          summary={onBoard ? `Saat ini: ${formatNumber(onBoard)} task di papan. ${most(largest)}` : ""}
          empty={onBoard > 0 ? null : filtered ? "Tidak ada task di papan yang cocok dengan filter." : "Belum ada task di papan."}
          rows={categories}
          unit="task"
          table={{ caption: "Task per kategori saat ini", columns: ["Kategori", "Task"], rows: categories.map((c) => ({ key: c.key, cells: [c.label, c.value] })) }}
        />
        <HBarChart
          title="Task terbuka per penerima tugas"
          summary={[open, ...(people.length ? [most(people)] : []), ...unassigned.map((u) => `${u.label}: ${formatNumber(u.value)}.`)].join(" ")}
          empty={people.length + unassigned.length > 0 ? null : filtered ? "Tidak ada task terbuka yang cocok dengan filter." : "Tidak ada task terbuka."}
          keepTable={assignees.length > 0}
          rows={[...topN(people, TOP, OTHER), ...unassigned]}
          unit="task terbuka"
          notes={["Task dengan beberapa penerima dihitung untuk setiap orang."]}
          table={{
            caption: `Task per penerima tugas sekarang; selesai: ${caption}`,
            columns: ["Penerima tugas", "Terbuka", "Poin terbuka", "Selesai"],
            rows: assignees.map((a) => ({ key: a.user_id ?? "none", cells: [a.name, a.open, a.open_points, a.done] })),
          }}
        />
        <HBarChart
          title="Task terbuka per label"
          summary={labels.length ? `${open} ${most(labels)}` : ""}
          empty={labels.length > 0 ? null : filtered ? "Tidak ada task terbuka berlabel yang cocok dengan filter." : "Tidak ada task terbuka yang berlabel."}
          rows={topN(labels, TOP, OTHER)}
          unit="task terbuka"
          notes={["Task dengan beberapa label dihitung untuk setiap label."]}
          table={{ caption: "Task terbuka per label", columns: ["Label", "Terbuka"], rows: labels.map((l) => ({ key: l.key, cells: [l.label, l.value] })) }}
        />
        <VelocityChart velocity={report.velocity} filtered={filtered} height={height} />
        <CreatedDoneChart points={report.created_vs_done} range={range} bucket={report.range.bucket} today={today} caption={caption} height={height} className="lg:col-span-2" />
      </div>
    </>
  );
}
