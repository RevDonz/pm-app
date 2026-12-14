"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { Columns3, X } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Board } from "@/components/board/Board";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { useCreateItem, type CreateExtra } from "@/components/board/useCreateItem";
import { CalendarSkeleton } from "@/components/calendar/CalendarSkeleton";
import { CalendarView } from "@/components/calendar/CalendarView";
import type { MonthChange } from "@/components/calendar/MonthNav";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { LayoutSwitcher } from "@/components/board/LayoutSwitcher";
import { HiddenCreatedNotice, hiddenCreatedText } from "@/components/board/HiddenCreatedNotice";
import { FilterBar, NoFilterMatches } from "@/components/filter/FilterBar";
import { PhoneFilterBar } from "@/components/filter/FilterSheet";
import { listSortFromSearch, ListSortControl, ListView, nextSortSearch, type ListSortUpdate } from "@/components/list/ListView";
import { GanttSkeleton } from "@/components/gantt/GanttSkeleton";
import { GanttView } from "@/components/gantt/GanttView";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { ColumnsMenu, ColumnsSheet } from "@/components/sheet/ColumnsMenu";
import { SheetSkeleton } from "@/components/sheet/SheetSkeleton";
import { SheetView } from "@/components/sheet/SheetView";
import { useSheetColumns } from "@/components/sheet/useSheetColumns";
import { cn } from "@/components/ui/cn";
import { LoadFailed } from "@/components/ui/LoadFailed";
import {
  EMPTY_FILTER,
  filterFromSearch,
  filterItems,
  isFilterActive,
  matches,
  nextFilterSearch,
  runningCycleId,
  searchString,
  type FilterUpdate,
  type MatchCtx,
} from "@/lib/filter";
import { calMonthOf } from "@/lib/calendar";
import { ganttZoomOf, type GanttZoom } from "@/lib/gantt";
import { CAL_PARAM, ENABLED_LAYOUTS, GZ_PARAM, type EnabledLayout, type Layout } from "@/lib/layouts";
import { shownLayout } from "@/lib/views";
import { useLookupInvalidation } from "@/lib/lookup";
import { flashRemote } from "@/lib/remoteFlash";
import { remoteToastText } from "@/lib/remoteToast";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import { toastQueue } from "@/lib/toasts";
import type { Item } from "@/lib/types";
import { useCardMeta } from "@/lib/subtasks";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useSameMap } from "@/lib/useSameMap";
import { useTodayWIB } from "@/lib/useNow";
import { useSavedViews } from "@/components/views/useSavedViews";
import { ViewsMenu } from "@/components/views/ViewsMenu";
import { useUser } from "@/lib/user-context";


// The task tab's load states, the same for every layout (spec §5.0.7, G90).
const TASKS_LOAD_FAILED = "Task tidak bisa dimuat.";
const TASKS_LOAD_FAILED_HINT = "Periksa koneksi Anda, lalu coba lagi.";
const TASKS_RESYNC_FAILED = "Gagal memuat ulang task. Mencoba lagi…";

export default function ProjectPage() {
  return (
    <Suspense fallback={<BoardSkeleton />}>
      <ProjectScreen />
    </Suspense>
  );
}

function ProjectScreen() {
  const project = useRouteProject();
  // An archived project: the board and list offer no writes (the api answers 409 project_archived anyway).
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const { sync } = state;
  // Copies of this project's tasks kept outside the store (archived, intake: the item panel, relation rows) go stale with its events.
  useLookupInvalidation(sync);
  const search = useSearchParams();
  const pathname = usePathname();
  const narrow = useMediaQuery("(max-width: 767px)");
  // Any of the five layouts in the URL; one not built yet shows the default (R15).
  const defaultLayout: EnabledLayout = narrow ? "list" : "board";
  const view = shownLayout(search, defaultLayout);
  const workflow = useWorkflowDialogs(sync, state.statuses);
  const content = useRef<HTMLDivElement>(null);
  const me = useUser();
  // Tabel's columns (Kolom): chosen in the toolbar, on phones in a sheet opened from the toolbar's ⋯ menu.
  const sheetColumns = useSheetColumns(me.id, project.id);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  // Diblokir, sub-task progress and parent keys come from the whole project, not the filtered view.
  const meta = useCardMeta(state.items, state.relations, state.statuses);

  // The filter lives in the URL (readable params, kept across Papan and Daftar); the store keeps every item.
  const searchKey = search.toString();
  const spec = useMemo(() => filterFromSearch(new URLSearchParams(searchKey)), [searchKey]);
  const filterActive = isFilterActive(spec);
  // --- filter context (T34): what "me", today, "current" cycle and the status categories mean for matches().
  const today = useTodayWIB();
  const currentCycleId = useMemo(() => runningCycleId(state.cycles.values(), today), [state.cycles, today]);
  const category = useMemo(() => new Map(state.statuses.map((s) => [s.id, s.category])), [state.statuses]);
  const matchCtx = useMemo<MatchCtx>(() => ({ meId: me.id, today, currentCycleId, category }), [me.id, today, currentCycleId, category]);
  const ctxNow = useRef(matchCtx);
  useEffect(() => {
    ctxNow.current = matchCtx;
  }, [matchCtx]);
  const cycleList = useMemo(() => [...state.cycles.values()], [state.cycles]);
  const moduleList = useMemo(() => [...state.modules.values()], [state.modules]);
  const filterSources = { fase2: state.fase2, statuses: state.statuses, cycles: cycleList, modules: moduleList, today };
  // The board starts every column over at its first page when the filter changes (bounded work per change).
  const filterKey = useMemo(() => JSON.stringify(spec.filters), [spec]);

  // --- saved views (T35): the List sort lives in the URL (sort=due / sort=-due) next to the filter and sv=<id>.
  const sort = useMemo(() => listSortFromSearch(new URLSearchParams(searchKey)), [searchKey]);
  // Like the filter: a change composes on the sort last written to the URL, not on the rendered `sort` (I1).
  const setSort = useCallback(
    (update: ListSortUpdate) => {
      const qs = searchString(nextSortSearch(new URLSearchParams(window.location.search), update));
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const views = useSavedViews({
    projectId: project.id,
    meId: me.id,
    defaultLayout,
    archived: !!(state.project ?? project).archived_at,
    fase2: state.fase2,
    shared: state.views,
    searchKey,
    pathname,
    members: state.members,
    labels: state.labels,
    statuses: state.statuses,
    cycles: cycleList,
    modules: moduleList,
  });
  // --- end saved views
  // --- end filter context

  // A quick add that the filter hides says so under its input until the next quick add (spec §5.7).
  const [hiddenCreated, setHiddenCreated] = useState<{ statusId: string; key: string; itemId: string } | null>(null);
  const specNow = useRef(spec);
  useEffect(() => {
    specNow.current = spec;
  }, [spec]);
  const onCreated = useCallback(
    (it: Item) => {
      const now = specNow.current;
      if (isFilterActive(now) && !matches(it, now, ctxNow.current)) setHiddenCreated({ statusId: it.status_id, key: it.key, itemId: it.id });
    },
    [],
  );
  const create = useCreateItem(project, sync, onCreated);
  const createItem = useCallback(
    (text: string, statusId: string | null, extra?: CreateExtra) => {
      setHiddenCreated(null);
      return create(text, statusId, extra);
    },
    [create],
  );
  const fresh = useMemo(() => filterItems(state.items, spec, matchCtx), [state.items, spec, matchCtx]);
  // A keystroke that leaves the result as it was keeps the previous Map, so the columns and cards do not re-render.
  const visible = useSameMap(fresh);
  // Every write composes on the filter last written to the URL, not on the rendered `spec`: useSearchParams
  // answers a write in a transition, and a change built on the rendered spec would drop one made in between.
  const setFilter = useCallback(
    (update: FilterUpdate) => {
      const qs = searchString(nextFilterSearch(new URLSearchParams(window.location.search), update));
      // history.replaceState updates useSearchParams without a server round trip (one per keystroke in the search box).
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const clearFilter = useCallback(() => setFilter(EMPTY_FILTER), [setFilter]);
  // The view switch writes the URL at once (like the filter), so a filter typed right after the click keeps it.
  const pickView = useCallback(
    (v: Layout) => {
      const q = new URLSearchParams(window.location.search);
      q.set("view", v);
      window.history.replaceState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );
  // Gantt's scale (gz=), written like the view.
  const zoom = ganttZoomOf(search);
  const pickZoom = useCallback(
    (z: GanttZoom) => {
      const q = new URLSearchParams(window.location.search);
      q.set(GZ_PARAM, z);
      window.history.replaceState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );
  // Kalender's month (cal=, spec §5.1): composed on the URL like the filter; "Hari ini" takes the param away.
  const setCalMonth = useCallback<MonthChange>(
    (update) => {
      const q = new URLSearchParams(window.location.search);
      if (update) q.set(CAL_PARAM, update(calMonthOf(q, today)));
      else q.delete(CAL_PARAM);
      const qs = searchString(q);
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname, today],
  );
  const noMatches = <NoFilterMatches onClear={clearFilter} />;
  // A filter that leaves nothing out of a project that has tasks: "no match", not "no task yet".
  const filtered = filterActive && state.items.size > 0;

  const hrefWith = useCallback(
    (set: Record<string, string>) => {
      const q = new URLSearchParams(search.toString());
      for (const [k, v] of Object.entries(set)) q.set(k, v);
      return `?${searchString(q)}`;
    },
    [search],
  );
  const itemKey = search.get("item");
  // Opening and closing a task writes the URL with the history API, like the filter: a router navigation
  // fetches the page from the server first, and offline that fails into the browser's error page.
  const closePanel = useCallback(() => {
    const q = new URLSearchParams(window.location.search);
    q.delete("item");
    const qs = searchString(q);
    window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
  }, [pathname]);
  const openKey = useCallback(
    (key: string) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", key);
      window.history.replaceState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );
  // Card links leave out the search text and the open task, so typing in the search box or opening
  // a task does not change every card's href (and re-render it). A plain click opens the card from
  // the live URL instead (openItem), which keeps the whole filter.
  const linkKey = useMemo(() => {
    const q = new URLSearchParams(searchKey);
    q.delete("q");
    q.delete("item");
    return searchString(q);
  }, [searchKey]);
  const itemHref = useCallback(
    (it: Item) => {
      const q = new URLSearchParams(linkKey);
      q.set("item", it.key);
      return `?${searchString(q)}`;
    },
    [linkKey],
  );
  const openItem = useCallback(
    (it: Item) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", it.key);
      window.history.pushState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
  );

  // Still hidden: the task exists and the current filter leaves it out (a remote change or a cleared filter ends the notice).
  const hiddenItem = hiddenCreated ? state.items.get(hiddenCreated.itemId) : undefined;
  const stillHidden = !!hiddenItem && filterActive && !matches(hiddenItem, spec, matchCtx);
  const createdNotice = useMemo(() => {
    if (!hiddenCreated || !stillHidden) return null;
    const node = (
      <HiddenCreatedNotice
        itemKey={hiddenCreated.key}
        onClearFilter={() => {
          setHiddenCreated(null);
          clearFilter();
        }}
        onOpen={() => {
          const it = sync.getState().items.get(hiddenCreated.itemId);
          if (it) openItem(it);
        }}
      />
    );
    return { statusId: hiddenCreated.statusId, node };
  }, [hiddenCreated, stillHidden, clearFilter, openItem, sync]);

  // Someone else's change: flash the card if it is on screen, otherwise a toast.
  useEffect(
    () =>
      sync.onRemoteChange((e: SyncEvent) => {
        // The view re-renders synchronously after this callback; look afterwards.
        setTimeout(() => {
          const st = sync.getState();
          const who = st.members.find((m) => m.id === e.actor_user_id)?.name ?? "Seseorang";
          const itemId = e.type.startsWith("comment.") ? (e.payload as { item_id?: string }).item_id : e.entity_id;
          const el = itemId ? content.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(itemId)}"]`) : null;
          if (el) {
            flashRemote(el.tagName === "LI" ? ((el.firstElementChild as HTMLElement | null) ?? el) : el);
            return;
          }
          const key = itemId ? (st.items.get(itemId)?.key ?? (e.payload as { key?: string }).key) : undefined;
          // null: an archive or a system change (auto-archive, unsnooze) stays quiet (spec §5.0.5).
          const text = remoteToastText(e, who, key);
          if (text !== null) toastQueue.push({ actorId: e.actor_user_id ?? "system", actorName: who, text });
        }, 0);
      }),
    [sync],
  );

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  // Board, Tabel and Gantt: from md up the page takes the rest of one viewport (the layout sizes itself to it when a
  // child is data-fills), so the row scrolls sideways at the window bottom and columns (Tabel, Gantt: the rows) scroll
  // inside. Below md the board is the single-column tab view and scrolls normally; Tabel limits its own height.
  const fills = view === "board" || view === "spreadsheet" || view === "gantt";
  const loaded = state.project !== null;
  // The toolbar's last control (spec §5.1): the layout switcher, offering the layouts built so far.
  const viewToggle = <LayoutSwitcher layout={view} hrefFor={(v) => hrefWith({ view: v })} onPick={pickView} enabled={ENABLED_LAYOUTS} phoneReadOnlyGantt />;

  // The layout's own toolbar controls (spec §5.1); on phones Daftar has its sort above the cards and Tabel "Kolom…" under ⋯.
  const controls =
    view === "list" ? <ListSortControl sort={sort} onSortChange={setSort} compact /> : view === "spreadsheet" ? <ColumnsMenu {...sheetColumns} /> : undefined;

  // One branch per enabled layout: adding a value to ENABLED_LAYOUTS without its branch here fails tsc.
  const layouts: Record<EnabledLayout, () => ReactNode> = {
    list: () => (
      <ListView
        project={project}
        sync={sync}
        resyncing={state.resyncing}
        statuses={state.statuses}
        items={visible}
        members={state.members}
        hrefFor={itemHref}
        onOpen={openItem}
        onQuickAdd={createItem}
        quickAddDisabled={state.resyncing}
        readOnly={archived}
        dropInterceptor={workflow.interceptor}
        sort={sort}
        onSortChange={setSort}
        filtered={filtered}
        noMatches={noMatches}
        createdNotice={createdNotice?.node}
        meta={meta}
        modules={state.fase2 ? state.modules : undefined}
      />
    ),
    board: () => (
      <Board
        project={project}
        sync={sync}
        resyncing={state.resyncing}
        statuses={state.statuses}
        items={visible}
        members={state.members}
        hrefFor={itemHref}
        onOpen={openItem}
        onQuickAdd={createItem}
        quickAddDisabled={state.resyncing}
        readOnly={archived}
        dropInterceptor={workflow.interceptor}
        filtered={filtered}
        noMatches={noMatches}
        createdNotice={createdNotice}
        meta={meta}
        filterKey={filterKey}
        archiveFrom={state.fase2 ? state.items : undefined}
      />
    ),
    spreadsheet: () => (
      <SheetView
        project={project}
        sync={sync}
        resyncing={state.resyncing}
        userId={me.id}
        statuses={state.statuses}
        items={visible}
        members={state.members}
        labels={state.labels}
        cycles={state.cycles}
        modules={state.modules}
        hrefFor={itemHref}
        onOpen={openItem}
        onQuickAdd={createItem}
        quickAddDisabled={state.resyncing}
        readOnly={archived}
        dropInterceptor={workflow.interceptor}
        sort={sort}
        onSortChange={setSort}
        filtered={filtered}
        noMatches={noMatches}
        createdNotice={createdNotice?.node}
        meta={meta}
      />
    ),
    calendar: () => (
      <CalendarView
        project={project}
        sync={sync}
        resyncing={state.resyncing}
        statuses={state.statuses}
        items={visible}
        members={state.members}
        month={calMonthOf(search, today)}
        today={today}
        onMonthChange={setCalMonth}
        hrefFor={itemHref}
        onOpen={openItem}
        onQuickAdd={createItem}
        quickAddDisabled={state.resyncing}
        readOnly={archived}
        filtered={filtered}
        noMatches={noMatches}
        createdNotice={createdNotice?.node}
      />
    ),
    gantt: () => (
      <GanttView
        project={project}
        sync={sync}
        statuses={state.statuses}
        items={visible}
        allItems={state.items}
        relations={state.relations}
        members={state.members}
        meta={meta}
        zoom={zoom}
        onZoomChange={pickZoom}
        hrefFor={itemHref}
        onOpen={openItem}
        onQuickAdd={createItem}
        quickAddDisabled={state.resyncing}
        readOnly={archived}
        filtered={filtered}
        noMatches={noMatches}
        createdNotice={createdNotice?.node}
      />
    ),
  };

  return (
    <div data-fills={fills || undefined} className={cn("flex flex-col gap-4", fills && "md:min-h-0 md:flex-1")}>
      {loaded && !narrow && (
        <FilterBar
          spec={spec}
          onChange={setFilter}
          members={state.members}
          labels={state.labels}
          meId={me.id}
          shown={visible.size}
          total={state.items.size}
          trailing={viewToggle}
          {...filterSources}
          leading={state.fase2 ? <ViewsMenu views={views} /> : undefined}
          layoutControls={controls}
        />
      )}
      {loaded && narrow && (
        <PhoneFilterBar
          spec={spec}
          onChange={setFilter}
          members={state.members}
          labels={state.labels}
          meId={me.id}
          shown={visible.size}
          trailing={viewToggle}
          {...filterSources}
          views={state.fase2 ? <ViewsMenu views={views} variant="sheet" /> : undefined}
          moreRef={moreButton}
          more={
            view === "spreadsheet" ? (
              <Menu.Item
                // Once the menu is closing: its focus return would fight the sheet's.
                onSelect={() => setTimeout(() => setColumnsOpen(true), 0)}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control px-3 text-base text-text outline-none data-[highlighted]:bg-bg"
              >
                <Columns3 aria-hidden className="size-4 text-muted" />
                Kolom…
              </Menu.Item>
            ) : undefined
          }
        />
      )}
      {narrow && view === "spreadsheet" && <ColumnsSheet open={columnsOpen} onOpenChange={setColumnsOpen} returnFocus={moreButton} {...sheetColumns} />}
      {loaded && views.notice && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          {views.notice}
          <button
            type="button"
            aria-label="Tutup pemberitahuan"
            onClick={views.dismissNotice}
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text max-md:size-11"
          >
            <X aria-hidden className="size-4" />
          </button>
        </p>
      )}

      {state.status === "error" && loaded && (
        <p role="status" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
          {TASKS_RESYNC_FAILED}
        </p>
      )}

      {!loaded ? (
        state.status === "error" ? (
          <LoadFailed className="mx-auto w-full max-w-md" title={TASKS_LOAD_FAILED} hint={TASKS_LOAD_FAILED_HINT} onRetry={() => retryProject(project.id)} />
        ) : view === "spreadsheet" ? (
          <SheetSkeleton columns={sheetColumns.columns} readOnly={archived} />
        ) : view === "calendar" ? (
          <CalendarSkeleton readOnly={archived} />
        ) : view === "gantt" ? (
          <GanttSkeleton readOnly={archived} />
        ) : (
          <BoardSkeleton />
        )
      ) : (
        <div ref={content} aria-busy={state.resyncing || undefined} className={cn("transition-opacity duration-150 ease-out", fills && "md:flex md:min-h-0 md:flex-1 md:flex-col", state.resyncing && "opacity-60")}>
          {layouts[view]()}
        </div>
      )}
      {/* Always mounted, so the hidden quick-add notice is announced when its text appears. */}
      <p role="status" className="sr-only">
        {createdNotice && hiddenCreated ? hiddenCreatedText(hiddenCreated.key) : ""}
      </p>
      {workflow.dialogs}
      {loaded && itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={closePanel} onOpenKey={openKey} hrefFor={itemHref} onOpen={openItem} />}
    </div>
  );
}
