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
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { ListView, type ListSort } from "@/components/list/ListView";
import { DeleteModuleDialog, ModuleDialog } from "@/components/modules/ModuleDialog";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { useLookupInvalidation } from "@/lib/lookup";
import { moduleProgressOf, moduleProgressText, moduleShare, pointsProgressText, startText, targetText, withModule } from "@/lib/modules";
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
 * Tambah task. The progress is counted from the store's board tasks, the same
 * set the list below shows and the api counts (ruling F28).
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
  const progress = useMemo(() => moduleProgressOf(inModule.values(), state.statuses, moduleId), [inModule, state.statuses, moduleId]);
  const lead = mod?.lead_user_id ? state.members.find((m) => m.id === mod.lead_user_id) : undefined;

  const create = useCreateItem(project, sync);
  const quickAdd = useCallback((text: string, statusId: string | null) => create(text, statusId, undefined, undefined, moduleId), [create, moduleId]);
  const target = useMemo<AddTarget | null>(
    () =>
      mod
        ? {
            name: mod.name,
            has: (it) => !!it.module_ids?.includes(mod.id),
            // The full set, read when it is sent; ids of modules deleted meanwhile are dropped (the api would refuse them).
            change: (id) => {
              const st = sync.getState();
              const cur = st.items.get(id)?.module_ids?.filter((x) => st.modules.has(x));
              return { module_ids: withModule(cur, mod.id) };
            },
            allIn: "Semua task di papan sudah ada di modul ini.",
          }
        : null,
    [mod, sync],
  );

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

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  if (!loaded) {
    return state.status === "error" ? (
      <CycleNotice title="Modul tidak bisa dimuat.">
        <Button onClick={() => retryProject(project.id)}>Coba lagi</Button>
      </CycleNotice>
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
      <CycleNotice title="Modul tidak ditemukan">
        <p className="text-base text-muted">Modul ini mungkin sudah dihapus.</p>
        <Link href={listHref} className="font-semibold text-accent-text hover:underline">
          Kembali ke Modul
        </Link>
      </CycleNotice>
    );
  }

  const writable = !archived;
  const dates = [mod.start_date && startText(mod.start_date, today), mod.target_date && targetText(mod.target_date, today)].filter(Boolean).join(" · ");
  const pointsShare = (() => {
    const open = progress.points_total - progress.points_cancelled;
    return open > 0 ? Math.min(1, progress.points_done / open) : 0;
  })();

  return (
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
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <ProgressBar label="Task" share={moduleShare(progress)} text={moduleProgressText(progress)} />
          <ProgressBar label="Poin" share={pointsShare} text={pointsProgressText(progress)} />
        </div>
        {progress.cancelled > 0 && <p className="text-xs text-muted">Task yang dibatalkan tidak dihitung.</p>}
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
      {itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={() => setItem(null, false)} onOpenKey={(k) => setItem(k, false)} hrefFor={hrefFor} onOpen={openItem} />}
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
  );
}

/** One labelled bar of the module's progress. */
function ProgressBar({ label, share, text }: { label: string; share: number; text: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-semibold text-text">{label}</span>
      <span aria-hidden className="block h-2 overflow-hidden rounded-chip bg-border">
        <span className={cn("block h-full rounded-chip bg-accent", share === 0 && "hidden")} style={{ width: `${share * 100}%` }} />
      </span>
      <span className="text-sm text-muted tabular-nums" data-module-progress={label}>
        {text}
      </span>
    </div>
  );
}
