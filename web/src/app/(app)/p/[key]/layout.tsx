"use client";

import { useParams, usePathname } from "next/navigation";
import { useMemo } from "react";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { ProjectArchivedBanner } from "@/components/project/ProjectArchivedBanner";
import { ProjectHeader } from "@/components/project/ProjectHeader";
import { activeTab } from "@/components/project/ProjectTabs";
import { RouteProjectContext, routeKey, useProjectByKey } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { isPageEditor } from "@/lib/pages";
import { useProject } from "@/lib/sync/useProject";
import type { Project } from "@/lib/types";

function Message({ children, tone = "plain" }: { children: React.ReactNode; tone?: "plain" | "danger" }) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={cn("mx-auto mt-16 max-w-md text-center text-lg font-semibold", tone === "danger" && "text-danger")}>
      {children}
    </p>
  );
}

/**
 * Every /p/[key] page: finds the project (active or archived), shows the
 * project header and, for an archived project, its banner; the page below reads
 * the project with useRouteProject().
 */
export default function ProjectLayout({ children }: { children: React.ReactNode }) {
  const params = useParams<{ key: string }>();
  const pathname = usePathname();
  const key = routeKey(params.key);
  const lookup = useProjectByKey(key, isPageEditor(pathname));

  switch (lookup.status) {
    case "pending":
      return activeTab(pathname) === "" ? <BoardSkeleton /> : <Message>Memuat…</Message>;
    case "error":
      return (
        <div className="mt-16 flex flex-col items-center gap-3">
          <Message tone="danger">Gagal memuat proyek.</Message>
          <Button onClick={lookup.retry} loading={lookup.retrying}>
            Coba lagi
          </Button>
        </div>
      );
    case "missing":
      return <Message>Proyek tidak ditemukan</Message>;
    case "found":
      return (
        <ProjectFrame key={lookup.project.id} project={lookup.project}>
          {children}
        </ProjectFrame>
      );
  }
}

function ProjectFrame({ project, children }: { project: Project; children: React.ReactNode }) {
  const state = useProject(project.id);
  const archived = !!(state.project ?? project).archived_at;
  const route = useMemo(() => ({ project, archived }), [project, archived]);
  return (
    <RouteProjectContext.Provider value={route}>
      {/* A page marked data-fills (the board view) takes the rest of one viewport from md up; 3rem = main's md:p-6 x 2. */}
      <div className="flex flex-col gap-4 md:has-[>[data-fills]]:h-[calc(100dvh-3rem)]">
        <ProjectHeader project={project} />
        {archived && <ProjectArchivedBanner projectId={project.id} />}
        {children}
      </div>
    </RouteProjectContext.Provider>
  );
}
