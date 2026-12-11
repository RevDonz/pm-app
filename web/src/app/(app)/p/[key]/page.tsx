"use client";

import { Settings, X } from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Board } from "@/components/board/Board";
import { BoardSkeleton } from "@/components/board/BoardSkeleton";
import { useCreateItem } from "@/components/board/useCreateItem";
import { ItemPanel } from "@/components/item/ItemPanel";
import { useWorkflowDialogs } from "@/components/item/useWorkflowDialogs";
import { ViewToggle, type View } from "@/components/board/ViewToggle";
import { HiddenCreatedNotice, hiddenCreatedText } from "@/components/board/HiddenCreatedNotice";
import { FilterBar, NoFilterMatches } from "@/components/filter/FilterBar";
import { PhoneFilterBar } from "@/components/filter/FilterSheet";
import { LIST_SORT_KEYS, ListSortControl, ListView, type ListSort } from "@/components/list/ListView";
import { Presence } from "@/components/shell/Presence";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import {
  EMPTY_FILTER,
  filterFromSearch,
  filterItems,
  isFilterActive,
  matches,
  nextFilterSearch,
  runningCycleId,
  sameEntries,
  searchString,
  type FilterUpdate,
  type MatchCtx,
} from "@/lib/filter";
import { flashRemote } from "@/lib/remoteFlash";
import { remoteToastText } from "@/lib/remoteToast";
import { useProjects } from "@/lib/queries";
import type { SyncEvent } from "@/lib/sync/ProjectSync";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import { toastQueue } from "@/lib/toasts";
import type { Item, Project } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useTodayWIB } from "@/lib/useNow";
import { sortFromSearch, withSort } from "@/lib/views";
import { useSavedViews } from "@/components/views/useSavedViews";
import { ViewsMenu } from "@/components/views/ViewsMenu";
import { useUser } from "@/lib/user-context";


export default function ProjectPage() {
  return (
    <Suspense fallback={<BoardSkeleton />}>
      <ProjectRoute />
    </Suspense>
  );
}

function Message({ children, tone = "plain" }: { children: React.ReactNode; tone?: "plain" | "danger" }) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={cn("mx-auto mt-16 max-w-md text-center text-lg font-semibold", tone === "danger" && "text-danger")}>
      {children}
    </p>
  );
}

function ProjectRoute() {
  const params = useParams<{ key: string }>();
  let key: string | null;
  try {
    key = decodeURIComponent(params.key).toUpperCase();
  } catch {
    key = null; // malformed escape such as %E0%A4
  }
  const projects = useProjects();

  if (key === null) return <Message>Proyek tidak ditemukan</Message>;
  if (projects.isPending) return <BoardSkeleton />;
  if (projects.isError) {
    return (
      <div className="mt-16 flex flex-col items-center gap-3">
        <Message tone="danger">Gagal memuat proyek.</Message>
        <Button onClick={() => projects.refetch()} loading={projects.isFetching}>
          Coba lagi
        </Button>
      </div>
    );
  }
  const project = projects.data.find((p) => p.key === key);
  if (!project) return <Message>Proyek tidak ditemukan</Message>;
  return <ProjectScreen key={project.id} project={project} />;
}

function ProjectScreen({ project }: { project: Project }) {
  const state = useProject(project.id);
  const { sync } = state;
  const search = useSearchParams();
  const pathname = usePathname();
  const narrow = useMediaQuery("(max-width: 767px)");
  const asked = search.get("view");
  const view: View = asked === "list" || asked === "board" ? asked : narrow ? "list" : "board";
  const workflow = useWorkflowDialogs(sync, state.statuses);
  const content = useRef<HTMLDivElement>(null);
  const me = useUser();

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
  const sort = useMemo<ListSort>(() => {
    const s = sortFromSearch(new URLSearchParams(searchKey));
    return s && (LIST_SORT_KEYS as readonly string[]).includes(s.key) ? (s as ListSort) : null;
  }, [searchKey]);
  const setSort = useCallback(
    (s: ListSort) => {
      const qs = searchString(withSort(new URLSearchParams(window.location.search), s));
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const views = useSavedViews({
    projectId: project.id,
    meId: me.id,
    defaultLayout: narrow ? "list" : "board",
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
    (text: string, statusId: string | null) => {
      setHiddenCreated(null);
      return create(text, statusId);
    },
    [create],
  );
  const fresh = useMemo(() => filterItems(state.items, spec, matchCtx), [state.items, spec, matchCtx]);
  // A keystroke that leaves the result as it was keeps the previous Map, so the columns and cards do not re-render.
  const [kept, setKept] = useState(fresh);
  const keep = fresh === kept || sameEntries(fresh, kept);
  if (!keep) setKept(fresh);
  const visible = keep ? kept : fresh;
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
    (v: View) => {
      const q = new URLSearchParams(window.location.search);
      q.set("view", v);
      window.history.replaceState(null, "", `${pathname}?${searchString(q)}`);
    },
    [pathname],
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
  // Card links leave out the search text, so typing in the search box does not
  // change every card's href (and re-render it). A plain click opens the card from
  // the live URL instead (openItem), which keeps the whole filter.
  const linkKey = useMemo(() => {
    const q = new URLSearchParams(searchKey);
    q.delete("q");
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
    return <Message tone="danger">Anda tidak lagi punya akses ke proyek ini</Message>;
  }
  // Board view: from md up the page is one viewport tall so the row scrolls sideways at the window bottom and columns scroll inside.
  // 3rem = 2 x main's md:p-6 (AppShell.tsx). Below md the board is the single-column tab view and scrolls normally.
  const boardFills = view === "board";
  const p = state.project ?? project;
  const loaded = state.project !== null;

  return (
    <div className={cn("flex flex-col gap-4", boardFills && "md:h-[calc(100dvh-3rem)]")}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <span aria-hidden>{p.emoji}</span>
          <span>{p.name}</span>
          <span className="rounded-chip bg-bg px-2 text-xs font-semibold leading-5 text-muted">{p.key}</span>
        </h1>
        <div className="flex items-center gap-3">
          <Presence projectId={project.id} members={state.members} />
          <Link
            href={`/p/${encodeURIComponent(project.key)}/settings`}
            aria-label="Pengaturan proyek"
            title="Pengaturan proyek"
            className="inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg hover:text-text md:size-9"
          >
            <Settings aria-hidden className="size-5" />
          </Link>
          <ViewToggle view={view} hrefFor={(v) => hrefWith({ view: v })} onPick={pickView} />
        </div>
      </header>

      {loaded && !narrow && (
        <FilterBar
          spec={spec}
          onChange={setFilter}
          members={state.members}
          labels={state.labels}
          meId={me.id}
          shown={visible.size}
          total={state.items.size}
          {...filterSources}
          leading={state.fase2 ? <ViewsMenu views={views} /> : undefined}
        >
          {view === "list" && <ListSortControl sort={sort} onSortChange={setSort} compact />}
        </FilterBar>
      )}
      {loaded && narrow && (
        <PhoneFilterBar
          spec={spec}
          onChange={setFilter}
          members={state.members}
          labels={state.labels}
          meId={me.id}
          shown={visible.size}
          {...filterSources}
          views={state.fase2 ? <ViewsMenu views={views} variant="sheet" /> : undefined}
        />
      )}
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
          Gagal memuat ulang papan. Mencoba lagi…
        </p>
      )}

      {!loaded ? (
        state.status === "error" ? (
          <section
            aria-labelledby="load-failed-title"
            className="mx-auto flex w-full max-w-md flex-col items-center gap-3 rounded-card border border-border bg-surface px-6 py-8 text-center shadow-card"
          >
            <h2 id="load-failed-title" className="text-lg font-bold">
              Papan tidak bisa dimuat
            </h2>
            <p role="status" className="text-base text-text">
              Periksa koneksi Anda, lalu coba lagi.
            </p>
            <Button onClick={() => retryProject(project.id)}>Coba lagi</Button>
          </section>
        ) : (
          <BoardSkeleton />
        )
      ) : (
        <div ref={content} aria-busy={state.resyncing || undefined} className={cn("transition-opacity duration-150 ease-out", boardFills && "md:flex md:min-h-0 md:flex-1 md:flex-col", state.resyncing && "opacity-60")}>
          {view === "list" ? (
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
              dropInterceptor={workflow.interceptor}
              sort={sort}
              onSortChange={setSort}
              filtered={filtered}
              noMatches={noMatches}
              createdNotice={createdNotice?.node}
            />
          ) : (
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
              dropInterceptor={workflow.interceptor}
              filtered={filtered}
              noMatches={noMatches}
              createdNotice={createdNotice}
              filterKey={filterKey}
            />
          )}
        </div>
      )}
      {/* Always mounted, so the hidden quick-add notice is announced when its text appears. */}
      <p role="status" className="sr-only">
        {createdNotice && hiddenCreated ? hiddenCreatedText(hiddenCreated.key) : ""}
      </p>
      {workflow.dialogs}
      {loaded && itemKey && <ItemPanel itemKey={itemKey} project={state} onClose={closePanel} onOpenKey={openKey} />}
    </div>
  );
}
