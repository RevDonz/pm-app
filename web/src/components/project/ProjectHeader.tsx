"use client";

import { Settings } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Presence } from "@/components/shell/Presence";
import { cn } from "@/components/ui/cn";
import type { Project } from "@/lib/types";
import { useProject } from "@/lib/sync/useProject";
import { ProjectTabs } from "./ProjectTabs";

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
  // Until the snapshot says otherwise, assume the current api (protocol 3): the tab row does not jump from
  // one tab to five on every load. A 1.1 api (rollback) drops the Fase 2 tabs once its snapshot arrives.
  const fase2 = state.project === null || state.fase2;

  return (
    <header className="flex shrink-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h1 className="flex min-w-0 items-center gap-2 text-2xl font-bold">
          <span aria-hidden>{p.emoji}</span>
          <span className="truncate">{p.name}</span>
          <span className="shrink-0 rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">{p.key}</span>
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
      <ProjectTabs projectKey={project.key} fase2={fase2} intakePending={intakePending} />
    </header>
  );
}
