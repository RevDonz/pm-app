"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronLeft, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useMemo, useState } from "react";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { useCreateItem } from "@/components/board/useCreateItem";
import { AddTasksDialog } from "@/components/cycles/AddTasksDialog";
import { BurndownChart } from "@/components/cycles/BurndownChart";
import { BurndownTable } from "@/components/cycles/BurndownTable";
import { CarryOverBanner } from "@/components/cycles/CarryOverBanner";
import { CycleNotice } from "@/components/cycles/CycleCard";
import { CycleDialog, DeleteCycleDialog } from "@/components/cycles/CycleDialog";
import { useBurndown, useCycleCount, useCycleInvalidation } from "@/components/cycles/useCycleData";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { ListView, type ListSort } from "@/components/list/ListView";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Chip } from "@/components/ui/Chip";
import { cn } from "@/components/ui/cn";
import { archivedInCycleText, idealNote, summaryText, todayIndex } from "@/lib/burndownGeometry";
import { carryOverTargets, cycleRangeText, cycleState, STATE_LABEL } from "@/lib/cycles";
import { useLookupInvalidation } from "@/lib/lookup";
import { useCardMeta } from "@/lib/subtasks";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { Cycle, Item } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useTodayWIB } from "@/lib/useNow";
import { formatDayMonth } from "@/lib/wib";

export default function CyclePage() {
  return (
    <Suspense fallback={<BoardSkeleton />}>
      <CycleScreen />
    </Suspense>
  );
}

const CLOSED = new Set(["done", "cancelled"]);
const menuItem = "flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-sm font-semibold outline-none md:min-h-9";

/**
 * /p/[key]/cycles/[id] (spec §5.7): the header (name, dates, state, goal, ⋯
 * Ubah / Hapus), the carry-over banner of an ended cycle, the burndown (summary
 * text first, chart or table, Poin | Jumlah task), then the cycle's tasks in
 * the Daftar view with a quick add that fills cycle_id and Tambah task.
 */
function CycleScreen() {
  const params = useParams<{ key: string; id: string }>();
  const cycleId = params.id;
  const project = useRouteProject();
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const { sync } = state;
  useLookupInvalidation(sync);
  useCycleInvalidation(sync, project.id);
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const today = useTodayWIB();
  const phone = useMediaQuery("(max-width: 767px)");
  const listHref = `/p/${encodeURIComponent(project.key)}/cycles`;
  const cycle = state.cycles.get(cycleId);
  const loaded = state.project !== null;
  const cs = cycle ? cycleState(cycle, today) : null;

  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [gone, setGone] = useState(false); // deleted here: leaving, not "not found"
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sort, setSort] = useState<ListSort>(null);
  const workflow = useWorkflowDialogs(sync, state.statuses);
  const meta = useCardMeta(state.items, state.relations, state.statuses);

  const inCycle = useMemo(() => {
    const m = new Map<string, Item>();
    for (const [id, it] of state.items) if (it.cycle_id === cycleId) m.set(id, it);
    return m;
  }, [state.items, cycleId]);
  const category = useMemo(() => new Map(state.statuses.map((s) => [s.id, s.category])), [state.statuses]);
  const openCount = useMemo(() => [...inCycle.values()].filter((it) => !CLOSED.has(category.get(it.status_id) ?? "")).length, [inCycle, category]);
  // The burndown counts archived tasks too (spec §5.7); the list cannot show them. Its count now minus the list
  // says how many. Not for an ended cycle: its burndown reads the last day, and tasks moved on since then differ.
  // Only from a settled answer: a refetch or a placeholder may lag the list (a task just added or archived).
  const counted = useCycleCount(cycleId, today, loaded && !!cycle && cs !== "ended", inCycle.size);
  const archivedNote = cs !== "ended" && counted.settled && counted.scope !== null ? archivedInCycleText(counted.scope, inCycle.size) : null;

  const create = useCreateItem(project, sync);
  const quickAdd = useCallback((text: string, statusId: string | null, cid?: string) => create(text, statusId, undefined, cid), [create]);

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
  // Always the second child of the page's fragment: when the cycle is deleted elsewhere the notice takes the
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
      <LoadFailed title="Siklus tidak bisa dimuat." onRetry={() => retryProject(project.id)} />
    ) : (
      <p role="status" className="mx-auto mt-16 text-center text-lg font-semibold">
        Memuat…
      </p>
    );
  }
  if (!state.fase2) return <CycleNotice title="Siklus belum tersedia." />;
  if (gone) return null;
  if (!cycle || !cs) {
    return (
      <>
        <CycleNotice title="Siklus tidak ditemukan.">
          <p className="text-base text-muted">Siklus ini mungkin sudah dihapus.</p>
          <Link href={listHref} className="font-semibold text-accent-text hover:underline">
            Kembali ke Siklus
          </Link>
        </CycleNotice>
        {panel}
      </>
    );
  }

  const writable = !archived;
  return (
    <>
      <div className={cn("flex flex-col gap-5", state.resyncing && "opacity-60")} aria-busy={state.resyncing || undefined}>
        <header className="flex flex-col gap-2">
          <Link href={listHref} className="-ml-1 inline-flex min-h-11 w-fit items-center gap-1 rounded-control pr-2 text-sm font-semibold text-muted hover:text-text md:min-h-8">
            <ChevronLeft aria-hidden className="size-4" />
            Siklus
          </Link>
          <div className="flex items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-bold">
                <span className="min-w-0 break-words">{cycle.name}</span>
                <Chip tone={cs === "current" ? "accent" : "neutral"} className="text-xs">
                  {STATE_LABEL[cs]}
                </Chip>
              </h2>
              <p className="text-sm text-muted">{cycleRangeText(cycle, today)}</p>
              {cycle.goal && <p className="max-w-3xl whitespace-pre-line break-words text-base text-text">{cycle.goal}</p>}
            </div>
            {writable && (
              <Menu.Root modal={false}>
                <Menu.Trigger
                  aria-label={`Aksi lain untuk ${cycle.name}`}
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

        {cs === "ended" && openCount > 0 && (
          <CarryOverBanner
            cycle={cycle}
            openCount={openCount}
            targets={carryOverTargets(state.cycles.values(), today, cycle.id)}
            canMove={writable}
            onMoved={(moved, target) => setNotice(moved > 0 ? `${moved} task dipindahkan ke ${target.name}.` : "Tidak ada task yang belum selesai di siklus ini.")}
          />
        )}
        <p role="status" className={cn("text-sm font-semibold text-success", !notice && "sr-only")}>
          {notice ?? ""}
        </p>

        <BurndownSection cycle={cycle} today={today} phone={phone} hasTasks={inCycle.size > 0} />

        <section aria-labelledby="cycle-tasks" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 id="cycle-tasks" className="text-lg font-semibold">
              Task <span className="font-normal text-muted tabular-nums">· {inCycle.size}</span>
            </h3>
            {writable && cs !== "ended" && (
              <Button variant="secondary" onClick={() => setAdding(true)}>
                <Plus aria-hidden className="size-4" />
                Tambah task
              </Button>
            )}
          </div>
          {cs === "ended" && writable && <p className="text-sm text-muted">Siklus yang sudah berakhir tidak menerima task baru.</p>}
          {archivedNote && (
            <p className="text-sm text-muted" data-cycle-archived-note="">
              {archivedNote}{" "}
              <Link href={`/p/${encodeURIComponent(project.key)}/archive`} className="font-semibold text-accent-text hover:underline">
                Lihat Arsip
              </Link>
            </p>
          )}
          <ListView
            project={project}
            sync={sync}
            resyncing={state.resyncing}
            statuses={state.statuses}
            items={inCycle}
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
            noMatches={<p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-base text-muted">Belum ada task di siklus ini.</p>}
            meta={meta}
            cycle={{ id: cycle.id, name: cycle.name, open: cs !== "ended" }}
            modules={state.modules}
          />
        </section>

        {workflow.dialogs}
        <CycleDialog open={editing} onOpenChange={setEditing} projectId={project.id} cycle={cycle} />
        <DeleteCycleDialog
          open={deleting}
          onOpenChange={setDeleting}
          cycle={cycle}
          onDeleted={() => {
            setGone(true);
            router.replace(listHref);
          }}
        />
        <AddTasksDialog
          open={adding}
          onOpenChange={setAdding}
          cycle={cycle}
          items={state.items}
          statuses={state.statuses}
          cycles={state.cycles}
          sync={sync}
          onAdded={(n) => setNotice(`${n} task ditambahkan ke ${cycle.name}.`)}
        />
      </div>
      {panel}
    </>
  );
}

/**
 * The burndown (spec §5.7): the summary text first, then the chart (or its
 * table), the Poin | Jumlah task switch and the note on Menunggu Konfirmasi.
 * An upcoming cycle asks nothing yet.
 */
function BurndownSection({ cycle, today, phone, hasTasks }: { cycle: Cycle; today: string; phone: boolean; hasTasks: boolean }) {
  const cs = cycleState(cycle, today);
  const [metric, setMetric] = useState<"points" | "count" | null>(null);
  const [asTable, setAsTable] = useState(false);
  const q = useBurndown(cycle.id, metric, today, cs !== "upcoming");
  const data = q.data;
  // The chosen unit shows at once; the answer's own until the user picks one.
  const shown = metric ?? data?.metric ?? "points";

  let body: React.ReactNode;
  let summary: string | null = null;
  if (cs === "upcoming") {
    body = <p className="py-6 text-center text-base text-muted">Grafik mulai terisi pada {formatDayMonth(cycle.start_date)}.</p>;
  } else if (!data) {
    body = q.isError ? (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <p role="alert" className="text-base font-semibold text-text">
          Grafik tidak bisa dimuat.
        </p>
        <Button variant="secondary" onClick={() => void q.refetch()} loading={q.isFetching}>
          Coba lagi
        </Button>
      </div>
    ) : (
      <div aria-hidden className="w-full animate-pulse rounded-control bg-muted/15 motion-reduce:animate-none" style={{ height: phone ? 200 : 240 }} />
    );
  } else if (data.days.every((d) => (d.scope ?? 0) === 0)) {
    // Nothing in scope on any day. With tasks listed below: under Poin they have no estimate; under Jumlah task
    // they joined after the cycle's dates (moved dates), so the chart has nothing for this range.
    body = (
      <p className="py-6 text-center text-base text-muted">
        {!hasTasks
          ? "Belum ada task di siklus ini."
          : data.metric === "points"
            ? "Task di siklus ini belum punya estimasi poin. Pilih Jumlah task."
            : "Grafik belum punya data untuk rentang tanggal ini."}
      </p>
    );
  } else {
    const idx = todayIndex(data.days, today);
    summary = summaryText(data, idx);
    body = asTable ? (
      <BurndownTable data={data} cycleName={cycle.name} />
    ) : (
      <div className="pt-6">
        <BurndownChart data={data} todayIdx={idx} showToday={cs === "current"} height={phone ? 200 : 240} />
      </div>
    );
  }
  const chartReady = !!data && summary !== null;

  return (
    <section aria-labelledby="cycle-burndown" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4 shadow-card max-md:-mx-1 max-md:px-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 id="cycle-burndown" className="text-lg font-semibold">
          Burndown
        </h3>
        {cs !== "upcoming" && (
          <div role="group" aria-label="Satuan grafik" className="inline-flex rounded-control border border-border bg-bg p-0.5">
            {(
              [
                ["points", "Poin"],
                ["count", "Jumlah task"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                aria-pressed={shown === m}
                onClick={() => setMetric(m)}
                className={cn(
                  "min-h-11 rounded-[6px] px-3 text-sm font-semibold transition-colors duration-150 ease-out md:min-h-8",
                  shown === m ? "bg-surface text-text shadow-card" : "text-muted hover:text-text",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {summary && (
        <p className="text-base font-semibold text-text tabular-nums" data-burndown-summary="">
          {summary}
        </p>
      )}
      <div className={cn("transition-opacity duration-150 ease-out", q.isPlaceholderData && "opacity-60")}>{body}</div>
      {chartReady && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5 text-xs text-muted">
            <p>Task di Menunggu Konfirmasi dihitung belum selesai.</p>
            {data && idealNote(data) && <p>{idealNote(data)}</p>}
          </div>
          <button type="button" onClick={() => setAsTable((t) => !t)} className="min-h-11 rounded-control px-2 text-sm font-semibold text-accent-text hover:underline md:min-h-8">
            {asTable ? "Lihat sebagai grafik" : "Lihat sebagai tabel"}
          </button>
        </div>
      )}
    </section>
  );
}
