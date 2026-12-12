"use client";

import { Boxes, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { CycleCardSkeleton, CycleNotice } from "@/components/cycles/CycleCard";
import { useCycleInvalidation, useCycleProgress } from "@/components/cycles/useCycleData";
import { ModuleCard, type ModuleProgressState } from "@/components/modules/ModuleCard";
import { ModuleDialog } from "@/components/modules/ModuleDialog";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { cn } from "@/components/ui/cn";
import { sortModules } from "@/lib/modules";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { Module } from "@/lib/types";
import { useTodayWIB } from "@/lib/useNow";

const GRID = "grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3";

/** The page title, the same form as Arsip and Intake (icon + text-lg). */
const TITLE = (
  <h2 className="flex items-center gap-2 text-lg font-bold">
    <Boxes aria-hidden className="size-5 text-muted" />
    Modul
  </h2>
);

/**
 * /p/[key]/modules (spec §5.8): every module as a card (name, lead, target,
 * progress), by name; Buat modul. The modules come from the project store, the
 * bars from GET /progress (shared with the cycles page).
 */
export default function ModulesPage() {
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const today = useTodayWIB();
  useCycleInvalidation(state.sync, project.id);
  const loaded = state.project !== null;
  const progress = useCycleProgress(project.id, today, loaded && state.fase2);
  const [creating, setCreating] = useState(false);
  const modules = useMemo(() => sortModules(state.modules.values()), [state.modules]);
  const members = useMemo(() => new Map(state.members.map((m) => [m.id, m])), [state.members]);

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
          <LoadFailed title="Modul tidak bisa dimuat." onRetry={() => retryProject(project.id)} />
        </div>
      );
    }
    return (
      <div aria-busy="true" className="flex flex-col gap-4">
        <p className="sr-only" role="status">
          Memuat modul…
        </p>
        <div className={GRID}>
          {[0, 1, 2].map((i) => (
            <CycleCardSkeleton key={i} />
          ))}
        </div>
      </div>
    );
  }
  if (!state.fase2) return <CycleNotice title="Modul belum tersedia." />;

  const progressOf = (m: Module): ModuleProgressState =>
    progress.isError && !progress.data
      ? { status: "error" }
      : !progress.data
        ? { status: "loading" }
        : { status: "ready", progress: progress.data.modules?.find((p) => p.module_id === m.id) };
  const href = (m: Module) => `/p/${encodeURIComponent(project.key)}/modules/${m.id}`;
  const createButton = !archived && (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden className="size-4" />
      Buat modul
    </Button>
  );

  return (
    <div className={cn("flex flex-col gap-6", state.resyncing && "opacity-60")} aria-busy={state.resyncing || undefined}>
      {modules.length === 0 ? (
        <>
          {TITLE}
          <section className="mx-auto flex w-full max-w-lg flex-col items-center gap-4 rounded-card border border-border bg-surface px-6 py-10 text-center shadow-card">
            <p className="text-base text-text">Belum ada modul. Kelompokkan task per fitur atau bagian aplikasi.</p>
            {createButton}
          </section>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {TITLE}
            {createButton}
          </div>
          <ul aria-label="Daftar modul" className={GRID}>
            {modules.map((m) => (
              <li key={m.id} className="flex min-w-0 flex-col [&>a]:flex-1">
                <ModuleCard module={m} lead={m.lead_user_id ? members.get(m.lead_user_id) : undefined} href={href(m)} today={today} progress={progressOf(m)} />
              </li>
            ))}
          </ul>
        </>
      )}
      <ModuleDialog open={creating} onOpenChange={setCreating} projectId={project.id} members={state.members} />
    </div>
  );
}
