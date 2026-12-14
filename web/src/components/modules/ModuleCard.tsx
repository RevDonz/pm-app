import Link from "next/link";
import { Avatar } from "@/components/ui/Avatar";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { moduleTasks, targetText, type ModuleProgress } from "@/lib/modules";
import { progressText } from "@/lib/progress";
import type { Member, Module } from "@/lib/types";

export type ModuleProgressState = { status: "loading" } | { status: "error" } | { status: "ready"; progress: ModuleProgress | undefined };

const NONE = { total: 0, done: 0, cancelled: 0 };

/**
 * One module on /modules (spec §5.8): the name, the lead's avatar, "Target 20
 * Jan", and the bar "68% · 34 dari 50 task" from GET /progress (archived
 * tasks included). The whole card links to the module.
 */
export function ModuleCard({ module, lead, href, today, progress }: { module: Module; lead: Member | undefined; href: string; today: string; progress: ModuleProgressState }) {
  const p = progress.status === "ready" ? (progress.progress ?? NONE) : NONE;
  const { done, total } = moduleTasks(p);
  return (
    <Link
      href={href}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card transition-colors duration-150 ease-out hover:border-border-strong"
    >
      <span className="flex min-w-0 items-start gap-3">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-lg font-semibold text-text">{module.name}</span>
          {module.target_date && <span className="text-sm text-muted">{targetText(module.target_date, today)}</span>}
        </span>
        {lead && (
          <span className="flex shrink-0 items-center" title={`Penanggung jawab: ${lead.name}`}>
            <span className="sr-only">Penanggung jawab:</span>
            <Avatar name={lead.name} color={lead.avatar_color} size="sm" />
          </span>
        )}
      </span>
      {module.description && <span className="line-clamp-2 whitespace-pre-line break-words text-sm text-text">{module.description}</span>}
      <span className="mt-auto flex flex-col gap-1.5">
        <ProgressBar done={done} total={total} label={`Progres ${module.name}`} />
        <span className="text-sm text-muted tabular-nums">
          {progress.status === "loading" ? "Memuat progres…" : progress.status === "error" ? "Progres tidak bisa dimuat." : progressText(done, total)}
        </span>
      </span>
    </Link>
  );
}
