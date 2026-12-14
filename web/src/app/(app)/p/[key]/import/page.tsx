"use client";

import { Archive, ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { CsvImportWizard } from "@/components/import/CsvImportWizard";
import { Uncertain } from "@/components/import/Outcome";
import { SourcePicker } from "@/components/import/SourcePicker";
import { TrelloWizard } from "@/components/import/TrelloWizard";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { clearImportMark, readImportMark, SOURCE_NAME, type ImportSource } from "@/lib/importRun";
import { useProject } from "@/lib/sync/useProject";
import type { Project } from "@/lib/types";
import { useUser } from "@/lib/user-context";

function Message({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div role="status" className="mx-auto mt-16 flex max-w-md flex-col gap-1 text-center">
      <p className="text-lg font-semibold">{title}</p>
      {children && <p className="text-muted">{children}</p>}
    </div>
  );
}

export default function ImportPage() {
  const me = useUser();
  const project = useRouteProject();
  if (me.role !== "admin") return <Message title="Anda tidak punya akses">Hanya admin yang bisa mengimpor task. Minta admin menjalankannya.</Message>;
  return <Import key={me.id} project={project} userId={me.id} />;
}

/**
 * Trello · Jira · Linear, then that source's wizard (spec §5.10.4). Every source the user opened stays mounted
 * (hidden), so an arrow key on the radio cards never costs a chosen file; the same when the project is archived
 * or reloads meanwhile.
 */
function Import({ project, userId }: { project: Project; userId: string }) {
  const state = useProject(project.id);
  const archived = useRouteArchived();
  const boardHref = `/p/${encodeURIComponent(project.key)}`;
  // An import this tab started and lost sight of: the page was reloaded or left while it ran.
  const [lost, setLost] = useState<ImportSource | null>(() => readImportMark(userId, project.id));
  const [source, setSource] = useState<ImportSource | null>(null);
  const [opened, setOpened] = useState<ImportSource[]>([]);
  const [steps, setSteps] = useState<Partial<Record<ImportSource, number>>>({});

  const choose = (s: ImportSource) => {
    setSource(s);
    setOpened((o) => (o.includes(s) ? o : [...o, s]));
  };
  const forget = () => {
    clearImportMark(userId, project.id);
    setLost(null);
  };

  if (state.status === "forbidden") return <Message title="Anda tidak lagi punya akses ke proyek ini" />;

  const header = (
    <header className="flex flex-col gap-1">
      <Link href={`${boardHref}/settings`} className="inline-flex min-h-11 items-center gap-1 self-start text-sm font-semibold text-accent-text hover:underline md:min-h-9">
        <ArrowLeft aria-hidden className="size-4" />
        Kembali ke pengaturan
      </Link>
      <h2 className="text-xl font-bold [overflow-wrap:anywhere]">
        Impor {source ? `dari ${SOURCE_NAME[source]}` : "task"} ke <span aria-hidden>{project.emoji}</span> {project.name}
      </h2>
    </header>
  );
  const ready = state.project !== null;
  const atStart = source === null || (steps[source] ?? 0) === 0;

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 md:gap-6">
      {header}
      {archived && (
        <div role="status" className="flex items-start gap-3 rounded-card border border-border bg-surface p-4">
          <Archive aria-hidden className="mt-0.5 size-5 shrink-0 text-muted" />
          <div>
            <p className="font-semibold">Proyek ini diarsipkan, jadi tidak bisa menerima impor.</p>
            <p className="text-sm text-muted">Pulihkan proyeknya dulu lewat tombol di atas, lalu lanjutkan di sini.</p>
          </div>
        </div>
      )}
      {!archived && !ready && (state.status === "error" ? <Message title="Gagal memuat proyek. Mencoba lagi…" /> : <Message title="Memuat proyek…" />)}
      <div hidden={archived || !ready} className="flex flex-col gap-4 md:gap-6 [&[hidden]]:hidden">
        {lost !== null ? (
          <Uncertain
            boardHref={boardHref}
            onOpenBoard={forget}
            note={`Halaman ini dimuat ulang atau ditinggalkan sebelum hasil impor dari ${SOURCE_NAME[lost]} diterima. Untuk mengimpor lagi, pilih berkas ekspor yang sama.`}
            onAgain={() => {
              choose(lost);
              forget();
            }}
          />
        ) : (
          <>
            {atStart && <SourcePicker value={source} onChange={choose} />}
            {ready &&
              opened.map((s) => {
                const props = { project, statuses: state.statuses, members: state.members, userId, onStep: (n: number) => setSteps((x) => ({ ...x, [s]: n })) };
                return (
                  <div key={s} hidden={s !== source}>
                    {s === "trello" ? <TrelloWizard {...props} /> : <CsvImportWizard {...props} source={s} />}
                  </div>
                );
              })}
          </>
        )}
      </div>
    </div>
  );
}
