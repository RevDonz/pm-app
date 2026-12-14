"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronLeft, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useMemo, useState } from "react";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { useCreateItem } from "@/components/board/useCreateItem";
import { TaskPickerDialog, type AddTarget } from "@/components/cycles/AddTasksDialog";
import { CycleNotice } from "@/components/cycles/CycleCard";
import { useCycleInvalidation, useCycleProgress } from "@/components/cycles/useCycleData";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { ListView, type ListSort } from "@/components/list/ListView";
import { DeleteModuleDialog, ModuleDialog } from "@/components/modules/ModuleDialog";
import { moduleAddTarget } from "@/components/modules/moduleTarget";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { cn } from "@/components/ui/cn";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useLookupInvalidation } from "@/lib/lookup";
import { moduleTasks, pointsProgressText, pointsShare, startText, targetText, type ModuleProgress } from "@/lib/modules";
import { progressText } from "@/lib/progress";
import { useCardMeta } from "@/lib/subtasks";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { Item } from "@/lib/types";
import { useTodayWIB } from "@/lib/useNow";

export default function ModulePage() {
  return (
    <Suspense fallback={<BoardSkeleton />}>
      <ModuleScreen />
    </Suspense>
  );
}

const menuItem = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";

/**
 * /p/[key]/modules/[id] (spec §5.8): the header (name, dates, lead,
 * description, ⋯ Ubah / Hapus), the progress in tasks and points, then the
 * module's tasks in the Daftar view with a quick add that fills module_ids and
 * Tambah task. The progress is the api's (GET /progress, like the module
 * cards): archived tasks count, so it can cover more than the list below.
 */
function ModuleScreen() {
  const params = useParams<{ key: string; id: string }>();
  const moduleId = params.id;
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const { sync } = state;
  useLookupInvalidation(sync);
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const today = useTodayWIB();
  const listHref = `/p/${encodeURIComponent(project.key)}/modules`;
  const mod = state.modules.get(moduleId);
  const loaded = state.project !== null;

  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [gone, setGone] = useState(false); // deleted here: leaving, not "not found"
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sort, setSort] = useState<ListSort>(null);
  const workflow = useWorkflowDialogs(sync, state.statuses);
  const meta = useCardMeta(state.items, state.relations, state.statuses);

  const inModule = useMemo(() => {
    const m = new Map<string, Item>();
    for (const [id, it] of state.items) if (it.module_ids?.includes(moduleId)) m.set(id, it);
    return m;
  }, [state.items, moduleId]);
  useCycleInvalidation(sync, project.id);
  const progress = useCycleProgress(project.id, today, loaded && state.fase2);
  const lead = mod?.lead_user_id ? state.members.find((m) => m.id === mod.lead_user_id) : undefined;

  const create = useCreateItem(project, sync);
  const quickAdd = useCallback((text: string, statusId: string | null) => create(text, statusId, { module_id: moduleId }), [create, moduleId]);
  const target = useMemo<AddTarget | null>(() => (mod ? moduleAddTarget(mod, () => sync.getState()) : null), [mod, sync]);

  // The task panel, like the board's: ?item=KEY through the history API (no server round trip).
  const itemKey = search.get("item");
  const setItem = useCallback(
    (key: string | null, push: boolean) => {
      const q = new URLSearchParams(window.location.search);
      if (key) q.set("item", key);
      else q.delete("item");
      const qs = q.toString();
      window.history[push ? "pushState" : "replaceState"](null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const hrefFor = useCallback((it: Item) => `?item=${encodeURIComponent(it.key)}`, []);
  const openItem = useCallback((it: Item) => setItem(it.key, true), [setItem]);
  // Always the second child of the page's fragment: when the module is deleted elsewhere the notice takes the
  // first child's place, and the open panel (a comment being typed) stays mounted instead of vanishing unasked.
  const panel = itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={() => setItem(null, false)} onOpenKey={(k) => setItem(k, false)} hrefFor={hrefFor} onOpen={openItem} />;

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  if (!loaded) {
    return state.status === "error" ? (
      <LoadFailed title="Modul tidak bisa dimuat." onRetry={() => retryProject(project.id)} />
    ) : (
      <p role="status" className="mx-auto mt-16 text-center text-lg font-semibold">
        Memuat…
      </p>
    );
  }
  if (!state.fase2) return <CycleNotice title="Modul belum tersedia." />;
  if (gone) return null;
  if (!mod || !target) {
    return (
      <>
        <CycleNotice title="Modul tidak ditemukan.">
          <p className="text-base text-muted">Modul ini mungkin sudah dihapus.</p>
          <Link href={listHref} className="font-semibold text-accent-text hover:underline">
            Kembali ke Modul
          </Link>
        </CycleNotice>
        {panel}
      </>
    );
  }

  const writable = !archived;
  const dates = [mod.start_date && startText(mod.start_date, today), mod.target_date && targetText(mod.target_date, today)].filter(Boolean).join(" · ");

  return (
    <>
      <div className={cn("flex flex-col gap-5", state.resyncing && "opacity-60")} aria-busy={state.resyncing || undefined}>
        <header className="flex flex-col gap-2">
          <Link href={listHref} className="-ml-1 inline-flex min-h-11 w-fit items-center gap-1 rounded-control pr-2 text-sm font-semibold text-muted hover:text-text md:min-h-8">
            <ChevronLeft aria-hidden className="size-4" />
            Modul
          </Link>
          <div className="flex items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="min-w-0 break-words text-2xl font-bold">{mod.name}</h2>
              {(dates || lead) && (
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
                  {dates && <span>{dates}</span>}
                  {lead && (
                    <span className="inline-flex items-center gap-1.5">
                      <Avatar name={lead.name} color={lead.avatar_color} size="sm" />
                      <span>
                        Penanggung jawab: <span className="font-semibold text-text">{lead.name}</span>
                      </span>
                    </span>
                  )}
                </p>
              )}
              {mod.description && <p className="max-w-3xl whitespace-pre-line break-words text-base text-text">{mod.description}</p>}
            </div>
            {writable && (
              <Menu.Root modal={false}>
                <Menu.Trigger
                  aria-label={`Aksi lain untuk ${mod.name}`}
                  className="inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150 ease-out hover:bg-bg hover:text-text md:size-9"
                >
                  <MoreHorizontal aria-hidden className="size-4" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content align="end" sideOffset={4} className="z-[60] min-w-44 rounded-card border border-border bg-surface p-1 shadow-card">
                    <Menu.Item onSelect={() => setEditing(true)} className={`${menuItem} text-text data-[highlighted]:bg-bg`}>
                      <Pencil aria-hidden className="size-4 text-muted" />
                      Ubah
                    </Menu.Item>
                    <Menu.Separator className="my-1 h-px bg-border" />
                    <Menu.Item onSelect={() => setDeleting(true)} className={`${menuItem} text-danger data-[highlighted]:bg-danger-bg`}>
                      <Trash2 aria-hidden className="size-4" />
                      Hapus
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            )}
          </div>
        </header>

        <section aria-labelledby="module-progress" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card max-md:-mx-1 max-md:px-3">
          <h3 id="module-progress" className="text-lg font-semibold">
            Progres
          </h3>
          {!progress.data ? (
            <p className="text-sm text-muted">{progress.isError ? "Progres tidak bisa dimuat." : "Memuat progres…"}</p>
          ) : (
            <ModuleBars progress={progress.data.modules?.find((p) => p.module_id === moduleId)} name={mod.name} />
          )}
        </section>

        <p role="status" className={cn("text-sm font-semibold text-success", !notice && "sr-only")}>
          {notice ?? ""}
        </p>

        <section aria-labelledby="module-tasks" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="module-tasks" className="text-lg font-semibold">
              Task <span className="font-normal text-muted tabular-nums">· {inModule.size}</span>
            </h3>
            {writable && (
              <Button variant="secondary" onClick={() => setAdding(true)}>
                <Plus aria-hidden className="size-4" />
                Tambah task
              </Button>
            )}
          </div>
          <ListView
            project={project}
            sync={sync}
            resyncing={state.resyncing}
            statuses={state.statuses}
            items={inModule}
            members={state.members}
            hrefFor={hrefFor}
            onOpen={openItem}
            onQuickAdd={quickAdd}
            quickAddDisabled={state.resyncing}
            readOnly={archived}
            dropInterceptor={workflow.interceptor}
            sort={sort}
            onSortChange={setSort}
            filtered
            noMatches={<p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-base text-muted">Belum ada task di modul ini.</p>}
            meta={meta}
            module={{ id: mod.id, name: mod.name }}
            modules={state.modules}
          />
        </section>

        {workflow.dialogs}
        <ModuleDialog open={editing} onOpenChange={setEditing} projectId={project.id} members={state.members} module={mod} />
        <DeleteModuleDialog
          open={deleting}
          onOpenChange={setDeleting}
          module={mod}
          onDeleted={() => {
            setGone(true);
            router.replace(listHref);
          }}
        />
        <TaskPickerDialog
          open={adding}
          onOpenChange={setAdding}
          target={target}
          items={state.items}
          statuses={state.statuses}
          sync={sync}
          onAdded={(n) => setNotice(`${n} task ditambahkan ke ${mod.name}.`)}
        />
      </div>
      {panel}
    </>
  );
}

const NO_TASKS: ModuleProgress = { module_id: "", total: 0, done: 0, cancelled: 0, points_total: 0, points_done: 0, points_cancelled: 0 };

/** The module's progress in tasks and in points. */
function ModuleBars({ progress = NO_TASKS, name }: { progress?: ModuleProgress; name: string }) {
  const tasks = moduleTasks(progress);
  const points = { ...progress, points_cancelled: progress.points_cancelled ?? 0 };
  const share = pointsShare(points);
  return (
    <>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-text">Task</span>
          <ProgressBar done={tasks.done} total={tasks.total} label={`Progres task ${name}`} />
          <span className="text-sm text-muted tabular-nums" data-module-progress="Task">
            {progressText(tasks.done, tasks.total)}
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-text">Poin</span>
          <span
            {...(points.points_total > points.points_cancelled
              ? { role: "progressbar", "aria-label": `Progres poin ${name}`, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.floor(share * 100), "aria-valuetext": pointsProgressText(points) }
              : { "aria-hidden": true })}
            className="block h-2 overflow-hidden rounded-chip bg-border"
          >
            <span className={cn("block h-full rounded-chip bg-accent", share === 0 && "hidden")} style={{ width: `${share * 100}%` }} />
          </span>
          <span className="text-sm text-muted tabular-nums" data-module-progress="Poin">
            {pointsProgressText(points)}
          </span>
        </div>
      </div>
      <p className="text-xs text-muted">Termasuk task di arsip. Task yang dibatalkan tidak dihitung.</p>
    </>
  );
}
