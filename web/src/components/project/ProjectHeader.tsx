"use client";

import { Settings } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Presence } from "@/components/shell/Presence";
import { cn } from "@/components/ui/cn";
import type { Project } from "@/lib/types";
import { useProject } from "@/lib/sync/useProject";
import { activeTab, ProjectTabs, ProjectTabsPlaceholder, tabRowFor } from "./ProjectTabs";

/**
 * Rows 1 and 2 of the project header (spec §5.4), on every /p/[key] page:
 * title, Presence and the one ⚙ link; then the tabs. Row 3, the Task toolbar,
 * belongs to the Task page.
 */
export function ProjectHeader({ project }: { project: Project }) {
  const state = useProject(project.id);
  const pathname = usePathname();
  const p = state.project ?? project;
  const settingsHref = `/p/${encodeURIComponent(project.key)}/settings`;
  const onSettings = pathname.split("/")[3] === "settings";
  let intakePending = 0;
  for (const it of state.intake.values()) if (it.intake_state === "pending") intakePending++;
  // Until the first snapshot a placeholder holds the row's height; then five tabs on protocol 3, else only Task.
  // A failed first snapshot on a Fase 2 tab keeps all five, so that tab still reads as active.
  const row = tabRowFor(state, activeTab(pathname));

  return (
    <header className="flex shrink-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h1 className="flex min-w-0 items-center gap-2 text-xl font-bold md:text-2xl">
          <span aria-hidden>{p.emoji}</span>
          <span className="line-clamp-2 break-words md:truncate">{p.name}</span>
          <span className="shrink-0 rounded-chip border border-border bg-surface px-2 text-xs font-semibold leading-5 text-muted max-sm:hidden">{p.key}</span>
        </h1>
        <div className="flex shrink-0 items-center gap-3">
          <Presence projectId={project.id} members={state.members} />
          <Link
            href={settingsHref}
            aria-label="Pengaturan proyek"
            title="Pengaturan proyek"
            aria-current={onSettings ? "page" : undefined}
            className={cn(
              "inline-flex size-11 items-center justify-center rounded-control hover:bg-bg hover:text-text md:size-9",
              onSettings ? "bg-accent/15 text-accent-text" : "text-muted",
            )}
          >
            <Settings aria-hidden className="size-5" />
          </Link>
        </div>
      </div>
      {row === "placeholder" ? <ProjectTabsPlaceholder /> : <ProjectTabs projectKey={project.key} fase2={row === "all"} intakePending={intakePending} />}
    </header>
  );
}
