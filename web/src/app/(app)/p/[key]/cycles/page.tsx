"use client";

import { CalendarRange, ChevronDown, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { CycleCard, CycleCardSkeleton, CycleNotice, type ProgressState } from "@/components/cycles/CycleCard";
import { CycleDialog } from "@/components/cycles/CycleDialog";
import { useCycleInvalidation, useCycleProgress } from "@/components/cycles/useCycleData";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { cn } from "@/components/ui/cn";
import { defaultCycleDraft, ENDED_SHOWN, groupCycles, STATE_LABEL, type CycleState } from "@/lib/cycles";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { Cycle } from "@/lib/types";
import { useTodayWIB } from "@/lib/useNow";

const GRID = "grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3";

/** The page title, the same form as Arsip and Intake (icon + text-lg). */
const TITLE = (
  <h2 className="flex items-center gap-2 text-lg font-bold">
    <CalendarRange aria-hidden className="size-5 text-muted" />
    Siklus
  </h2>
);

/**
 * /p/[key]/cycles (spec §5.7): Berjalan · Akan datang · Berakhir (folded, the
 * 10 newest first), each cycle a card with its progress; Buat siklus. The
 * cycles come from the project store, the bars from GET /progress.
 */
export default function CyclesPage() {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const today = useTodayWIB();
  useCycleInvalidation(state.sync, project.id);
  const loaded = state.project !== null;
  const progress = useCycleProgress(project.id, today, loaded && state.fase2);
  const [creating, setCreating] = useState(false);
  const cycles = useMemo(() => [...state.cycles.values()], [state.cycles]);
  const groups = useMemo(() => groupCycles(cycles, today), [cycles, today]);
  const [endedOpen, setEndedOpen] = useState(false);
  const [endedAll, setEndedAll] = useState(false);

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  if (!loaded) {
    if (state.status === "error") {
      return (
        <div className="flex flex-col gap-6">
          {TITLE}
          <LoadFailed title="Siklus tidak bisa dimuat." onRetry={() => retryProject(project.id)} />
        </div>
      );
    }
    return (
      <div aria-busy="true" className="flex flex-col gap-4">
        <p className="sr-only" role="status">
          Memuat siklus…
        </p>
        <div className={GRID}>
          {[0, 1, 2].map((i) => (
            <CycleCardSkeleton key={i} />
          ))}
        </div>
      </div>
    );
  }
  if (!state.fase2) return <CycleNotice title="Siklus belum tersedia." />;

  const progressOf = (c: Cycle): ProgressState =>
    progress.isError && !progress.data
      ? { status: "error" }
      : !progress.data
        ? { status: "loading" }
        : { status: "ready", progress: progress.data.cycles.find((p) => p.cycle_id === c.id) };
  const href = (c: Cycle) => `/p/${encodeURIComponent(project.key)}/cycles/${c.id}`;
  const createButton = !archived && (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden className="size-4" />
      Buat siklus
    </Button>
  );
  const cards = (list: Cycle[]) => (
    <div className={GRID}>
      {list.map((c) => (
        <CycleCard key={c.id} cycle={c} href={href(c)} today={today} progress={progressOf(c)} />
      ))}
    </div>
  );
  const group = (s: Exclude<CycleState, "ended">) =>
    groups[s].length > 0 && (
      <section aria-labelledby={`cycles-${s}`} className="flex flex-col gap-2">
        <h3 id={`cycles-${s}`} className="text-sm font-semibold uppercase tracking-wide text-muted">
          {STATE_LABEL[s]}
        </h3>
        {cards(groups[s])}
      </section>
    );
  const ended = endedAll ? groups.ended : groups.ended.slice(0, ENDED_SHOWN);

  return (
    <div className={cn("flex flex-col gap-6", state.resyncing && "opacity-60")} aria-busy={state.resyncing || undefined}>
      {cycles.length === 0 ? (
        <>
          {TITLE}
          <section className="mx-auto flex w-full max-w-lg flex-col items-center gap-4 rounded-card border border-border bg-surface px-6 py-10 text-center shadow-card">
            <p className="text-base text-text">Belum ada siklus. Siklus (sprint) membantu tim fokus pada pekerjaan 1–2 minggu ke depan.</p>
            {createButton}
          </section>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {TITLE}
            {createButton}
          </div>
          {group("current")}
          {group("upcoming")}
          {groups.ended.length > 0 && (
            <section aria-labelledby="cycles-ended" className="flex flex-col gap-2">
              <h3 id="cycles-ended">
                <button
                  type="button"
                  aria-expanded={endedOpen}
                  aria-controls="cycles-ended-list"
                  onClick={() => setEndedOpen((o) => !o)}
                  className="-mx-2 inline-flex min-h-11 items-center gap-1.5 rounded-control px-2 text-sm font-semibold uppercase tracking-wide text-muted hover:bg-bg hover:text-text md:min-h-9"
                >
                  <ChevronDown aria-hidden className={cn("size-4 transition-transform duration-150 ease-out", !endedOpen && "-rotate-90")} />
                  {STATE_LABEL.ended} · {groups.ended.length}
                </button>
              </h3>
              {endedOpen && (
                <div id="cycles-ended-list" className="flex flex-col gap-3">
                  {cards(ended)}
                  {groups.ended.length > ENDED_SHOWN && !endedAll && (
                    <div>
                      <Button variant="secondary" onClick={() => setEndedAll(true)}>
                        Tampilkan semua ({groups.ended.length})
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
      <CycleDialog open={creating} onOpenChange={setCreating} projectId={project.id} draft={defaultCycleDraft(cycles, today)} />
    </div>
  );
}
