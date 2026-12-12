"use client";

import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { QuickAdd } from "@/components/board/QuickAdd";
import { useCreateItem } from "@/components/board/useCreateItem";
import { FilterBar } from "@/components/filter/FilterBar";
import { PhoneFilterBar } from "@/components/filter/FilterSheet";
import { AcceptDialog } from "@/components/intake/AcceptDialog";
import { DeclineDialog, type DeclinedBefore, type DeclineInput } from "@/components/intake/DeclineDialog";
import { DuplicateDialog } from "@/components/intake/DuplicateDialog";
import { IntakeActionBar } from "@/components/intake/IntakeActionBar";
import { IntakeList, IntakeSkeleton } from "@/components/intake/IntakeList";
import { SnoozeDateDialog } from "@/components/intake/SnoozeMenu";
import { ItemPanel } from "@/components/item/ItemPanel";
import { loadItemDetail } from "@/components/item/useItemDescription";
import { useRouteArchived, useRouteProject } from "@/components/project/routeProject";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { cn } from "@/components/ui/cn";
import { ApiError } from "@/lib/api";
import { EMPTY_FILTER, filterFromSearch, isFilterActive, matches, nextFilterSearch, searchString, type FilterSpecV1, type FilterUpdate, type MatchCtx } from "@/lib/filter";
import {
  acceptCycles,
  acceptIntake,
  afterReopen,
  declinedRefreshNeeded,
  nextKeyAfter,
  declinedBefore,
  declinedQueryKey,
  declineIntake,
  duplicateIntake,
  fetchDeclinedPage,
  INTAKE_EMPTY,
  INTAKE_LOAD_FAILED,
  INTAKE_NO_MATCH,
  INTAKE_PLACEHOLDER,
  INTAKE_SUBTITLE,
  INTAKE_TABS,
  INTAKE_TITLE,
  intakeRows,
  intakeTabFrom,
  reopenIntake,
  snoozeIntake,
  type AcceptInput,
  type DeclinedPage,
  type IntakeTab,
} from "@/lib/intake";
import { useLookupInvalidation } from "@/lib/lookup";
import { inIntake } from "@/lib/readOnly";
import { showSnackbar } from "@/lib/snackbar";
import { retryProject } from "@/lib/sync/socket";
import { useProject } from "@/lib/sync/useProject";
import type { Activity, Item } from "@/lib/types";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useNow, useTodayWIB } from "@/lib/useNow";
import { useUser } from "@/lib/user-context";
import { formatWeekdayDayMonth } from "@/lib/wib";

/** /p/[key]/intake (spec §5.5): requests waiting to be screened. */
export default function IntakePage() {
  return (
    <Suspense fallback={<IntakeSkeleton />}>
      <IntakeScreen />
    </Suspense>
  );
}

const TAB_LABEL: Record<IntakeTab, string> = { pending: "Menunggu", snoozed: "Ditunda", declined: "Ditolak" };
const INTAKE_CREATE = { intake: true } as const;
/** Only the 1.1 fields filter the Intake list (spec §5.5: assignee, label, type, priority, text). */
const V1_KEYS = ["assignee_ids", "label_ids", "type", "priority", "q"] as const;

type DialogState = { kind: "accept" | "decline" | "duplicate" | "date"; item: Item } | null;

/**
 * Whether a request was declined before (a second decline emails the
 * requester again): its activity in the store, else GET /api/items/{id}
 * (joining the panel's own request when one is in flight).
 */
function useDeclinedBefore(open: { item: Item } | null, activity: Map<string, Activity[]>): { known: DeclinedBefore; checking: boolean } {
  // Asked afresh for every dialog opened (`open` is the dialog's state object): a copy from an earlier one may be old.
  const [fetched, setFetched] = useState<{ open: object; yes: boolean | null } | null>(null);
  const item = open?.item ?? null;
  // The store's activity proves a decline when it has one; its absence proves nothing (it may hold only the
  // rows streamed since), so then the item's activity is read (joining the panel's request when one is in flight).
  const storeSays = item ? declinedBefore(activity.get(item.id)) : false;
  // Only a request with a requester email can cost a second email.
  const id = item?.requester?.email && !storeSays ? item.id : null;
  useEffect(() => {
    if (!id || !open) return;
    let off = false;
    loadItemDetail(id).then(
      (d) => !off && setFetched({ open, yes: declinedBefore(d.activity) }),
      // Could not be read: unknown, so the dialog warns to be safe.
      () => !off && setFetched({ open, yes: null }),
    );
    return () => {
      off = true;
    };
  }, [id, open]);
  if (storeSays) return { known: true, checking: false };
  if (!id) return { known: false, checking: false };
  const got = fetched?.open === open ? fetched : null;
  return got ? { known: got.yes, checking: false } : { known: null, checking: true };
}

function IntakeScreen() {
  const project = useRouteProject();
  // An archived project: no intake writes (409 project_archived); the list and the panel stay readable.
  const archived = useRouteArchived();
  const state = useProject(project.id);
  const { sync } = state;
  // The panel's copy of a declined request comes from the lookup cache: keep it in step with this project's events.
  useLookupInvalidation(sync);
  const qc = useQueryClient();
  const router = useRouter();
  const me = useUser();
  const search = useSearchParams();
  const pathname = usePathname();
  const wide = useMediaQuery("(min-width: 1280px)");
  const narrow = useMediaQuery("(max-width: 767px)");
  const now = useNow();
  const today = useTodayWIB();
  const loaded = state.project !== null;
  const tabsId = useId();

  const searchKey = search.toString();
  const tab = intakeTabFrom(search.get("tab"));
  const itemKey = search.get("item");

  // --- filter: the 1.1 fields from the URL; the tab gives intake_states (ruling F14, spec §5.9).
  const spec = useMemo<FilterSpecV1>(() => {
    const f = filterFromSearch(new URLSearchParams(searchKey)).filters;
    return { v: 1, filters: { ...EMPTY_FILTER.filters, ...Object.fromEntries(V1_KEYS.map((k) => [k, f[k]])) } };
  }, [searchKey]);
  const category = useMemo(() => new Map(state.statuses.map((s) => [s.id, s.category])), [state.statuses]);
  const matchCtx = useMemo<MatchCtx>(() => ({ meId: me.id, today, currentCycleId: null, category }), [me.id, today, category]);
  const setFilter = useCallback(
    (update: FilterUpdate) => {
      const qs = searchString(nextFilterSearch(new URLSearchParams(window.location.search), update));
      window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname],
  );
  const clearFilter = useCallback(() => setFilter(EMPTY_FILTER), [setFilter]);

  // --- the Ditolak list: TanStack, never ProjectSync; refreshed on a decline or a reopen (F14).
  const declined = useInfiniteQuery({
    queryKey: declinedQueryKey(project.id),
    queryFn: ({ pageParam, signal }) => fetchDeclinedPage(project.id, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: DeclinedPage) => last.next_cursor ?? undefined,
    enabled: tab === "declined" && loaded && state.fase2,
    retry: (n, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && n < 1,
    refetchOnWindowFocus: false,
  });
  useEffect(
    () =>
      sync.onApplied((e) => {
        const key = declinedQueryKey(project.id);
        const held = (id: string) => !!qc.getQueryData<InfiniteData<DeclinedPage>>(key)?.pages.some((pg) => pg.items.some((x) => x.id === id));
        if (declinedRefreshNeeded(e, held)) void qc.invalidateQueries({ queryKey: key });
      }),
    [sync, qc, project.id],
  );

  // --- rows of the tab, and the counts on the tabs.
  const pending = useMemo(() => intakeRows(state.intake, "pending"), [state.intake]);
  const snoozed = useMemo(() => intakeRows(state.intake, "snoozed"), [state.intake]);
  const declinedRows = useMemo(() => declined.data?.pages.flatMap((p) => p.items) ?? [], [declined.data]);
  const rows = tab === "pending" ? pending : tab === "snoozed" ? snoozed : declinedRows;
  const tabSpec = useMemo<FilterSpecV1>(() => ({ v: 1, filters: { ...spec.filters, intake_states: [tab] } }), [spec, tab]);
  const shown = useMemo(() => rows.filter((it) => matches(it, tabSpec, matchCtx)), [rows, tabSpec, matchCtx]);
  const filterActive = isFilterActive(spec);

  // --- URL: the tab and the open request (?item=KEY), written with the history API like the board.
  const writeUrl = useCallback(
    (q: URLSearchParams, push = false) => {
      const qs = searchString(q);
      const url = qs ? `${pathname}?${qs}` : pathname;
      if (push) window.history.pushState(null, "", url);
      else window.history.replaceState(null, "", url);
    },
    [pathname],
  );
  const setTab = useCallback(
    (t: IntakeTab) => {
      const q = new URLSearchParams(window.location.search);
      if (t === "pending") q.delete("tab");
      else q.set("tab", t);
      q.delete("item");
      writeUrl(q);
    },
    [writeUrl],
  );
  const closePanel = useCallback(() => {
    const q = new URLSearchParams(window.location.search);
    q.delete("item");
    writeUrl(q);
  }, [writeUrl]);
  const openKey = useCallback(
    (key: string) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", key);
      writeUrl(q);
    },
    [writeUrl],
  );
  const itemHref = useCallback(
    (it: Item) => {
      const q = new URLSearchParams(searchKey);
      q.set("item", it.key);
      return `?${searchString(q)}`;
    },
    [searchKey],
  );
  // Split view: picking another row replaces the selection; the sheet: Back closes it.
  const openItem = useCallback(
    (it: Item) => {
      const q = new URLSearchParams(window.location.search);
      q.set("item", it.key);
      writeUrl(q, !wide);
    },
    [writeUrl, wide],
  );
  /** After a request left the list: the split view shows the next one, the sheet closes. */
  const shownNow = useRef(shown);
  useEffect(() => {
    shownNow.current = shown;
  }, [shown]);
  const nextAfter = useCallback(
    (it: Item): string | null => {
      return wide ? nextKeyAfter(shownNow.current, it.id) : null;
    },
    [wide],
  );
  const moveOn = useCallback((key: string | null) => (key ? openKey(key) : closePanel()), [openKey, closePanel]);

  // --- quick add: "Catat permintaan…" records a pending request.
  const create = useCreateItem(project, sync, undefined, INTAKE_CREATE);
  const quickRef = useRef<HTMLInputElement>(null);

  // --- actions.
  const [dialog, setDialog] = useState<DialogState>(null);
  const [reopening, setReopening] = useState<ReadonlySet<string>>(new Set());
  const boardItems = useMemo(() => [...state.items.values()], [state.items]);
  const priorDecline = useDeclinedBefore(dialog && (dialog.kind === "decline" || dialog.kind === "duplicate") ? dialog : null, state.activity);
  const refreshDeclined = useCallback(() => void qc.invalidateQueries({ queryKey: declinedQueryKey(project.id) }), [qc, project.id]);

  const accept = async (it: Item, input: AcceptInput): Promise<string | null> => {
    const next = nextAfter(it);
    const res = await acceptIntake(sync, it.id, input);
    if (!res.ok) return res.message;
    setDialog(null);
    moveOn(next);
    showSnackbar({
      text: `${it.key} diterima ke papan.`,
      action: { label: "Buka di papan", run: () => router.push(`/p/${encodeURIComponent(project.key)}?item=${encodeURIComponent(it.key)}`) },
    });
    return null;
  };
  const decline = async (it: Item, input: DeclineInput): Promise<string | null> => {
    const next = nextAfter(it);
    const res = await declineIntake(sync, it.id, input);
    if (!res.ok) return res.message;
    setDialog(null);
    moveOn(next);
    refreshDeclined();
    showSnackbar({ text: `${it.key} ditolak.` });
    return null;
  };
  const duplicate = async (it: Item, input: { item_id: string; notify_requester?: boolean }, target: Item): Promise<string | null> => {
    const next = nextAfter(it);
    const res = await duplicateIntake(sync, it.id, input);
    if (!res.ok) return res.message;
    setDialog(null);
    moveOn(next);
    refreshDeclined();
    showSnackbar({ text: `${it.key} ditandai duplikat dari ${target.key}.` });
    return null;
  };
  const snooze = async (it: Item, until: string): Promise<string | null> => {
    // In Ditunda the row stays (a new date); elsewhere it leaves the list.
    const next = tab === "snoozed" ? it.key : nextAfter(it);
    const res = await snoozeIntake(sync, it.id, until);
    if (!res.ok) return res.message;
    setDialog(null);
    if (next !== it.key) moveOn(next);
    showSnackbar({ text: `${it.key} ditunda sampai ${formatWeekdayDayMonth(until)}.` });
    return null;
  };
  const reopen = async (it: Item) => {
    if (reopening.has(it.id)) return;
    setReopening((s) => new Set(s).add(it.id));
    const res = await reopenIntake(sync, it.id);
    setReopening((s) => {
      const n = new Set(s);
      n.delete(it.id);
      return n;
    });
    if (!res.ok) return showSnackbar({ text: res.message });
    // Off the Ditolak list at once, the panel's copy reads pending; the intake.updated echo brings it to Menunggu.
    afterReopen(qc, project.id, it);
    showSnackbar({ text: `${it.key} dibuka lagi.` });
  };

  const barFor = (it: Item) =>
    archived || !inIntake(it) ? null : (
      <IntakeActionBar
        item={it}
        placement={wide ? "top" : "bottom"}
        disabled={state.resyncing}
        reopening={reopening.has(it.id)}
        actions={{
          onAccept: () => setDialog({ kind: "accept", item: it }),
          onDecline: () => setDialog({ kind: "decline", item: it }),
          onDuplicate: () => setDialog({ kind: "duplicate", item: it }),
          onSnooze: (until) =>
            void snooze(it, until).then((err) => {
              if (err) showSnackbar({ text: err });
            }),
          onPickDate: () => setDialog({ kind: "date", item: it }),
          onReopen: () => void reopen(it),
        }}
      />
    );

  // --- tabs: arrow keys move between them (WAI-ARIA tabs, automatic activation).
  const tabRefs = useRef<Record<IntakeTab, HTMLButtonElement | null>>({ pending: null, snoozed: null, declined: null });
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = INTAKE_TABS.indexOf(tab);
    const to = e.key === "ArrowRight" ? INTAKE_TABS[(i + 1) % 3] : e.key === "ArrowLeft" ? INTAKE_TABS[(i + 2) % 3] : e.key === "Home" ? INTAKE_TABS[0] : e.key === "End" ? INTAKE_TABS[2] : null;
    if (!to) return;
    e.preventDefault();
    setTab(to);
    tabRefs.current[to]?.focus();
  };
  const count: Record<IntakeTab, number | null> = { pending: loaded ? pending.length : null, snoozed: loaded ? snoozed.length : null, declined: null };

  if (state.status === "forbidden") {
    return (
      <p role="alert" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold text-danger">
        Anda tidak lagi punya akses ke proyek ini
      </p>
    );
  }
  // Against an api older than protocol 3 there is no intake (the tab is hidden too).
  if (loaded && !state.fase2) {
    return (
      <p role="status" className="mx-auto mt-16 max-w-md text-center text-lg font-semibold">
        Intake belum tersedia.
      </p>
    );
  }

  // Without the snapshot Ditolak's own list never starts: a failed snapshot fails every tab.
  const snapshotFailed = !loaded && state.status === "error";
  const failed = snapshotFailed || (tab === "declined" && declined.isError && declinedRows.length === 0);
  const loading = tab === "declined" ? !loaded || declined.isPending : !loaded;
  const listBody = failed ? (
    <LoadFailed title={INTAKE_LOAD_FAILED} onRetry={() => (snapshotFailed ? retryProject(project.id) : void declined.refetch())} busy={!snapshotFailed && declined.isFetching} />
  ) : loading ? (
    <IntakeSkeleton />
  ) : shown.length === 0 ? (
    rows.length > 0 && filterActive ? (
      <section className="flex flex-col items-center gap-2 rounded-card border border-dashed border-border-strong bg-surface px-6 py-8 text-center">
        <p className="text-base font-semibold">{INTAKE_NO_MATCH}</p>
        <Button variant="secondary" onClick={clearFilter} className="mt-1">
          Hapus semua filter
        </Button>
      </section>
    ) : (
      <p role="status" className="flex flex-col items-center gap-2 rounded-card border border-dashed border-border px-6 py-10 text-center text-base text-muted">
        <Inbox aria-hidden className="size-6 text-muted" />
        {INTAKE_EMPTY[tab]}
      </p>
    )
  ) : (
    <>
      <IntakeList
        tab={tab}
        rows={shown}
        members={state.members}
        meId={me.id}
        now={now}
        selectedId={itemKey ? shown.find((x) => x.key === itemKey.toUpperCase())?.id : null}
        hrefFor={itemHref}
        onOpen={openItem}
        onReopen={archived ? undefined : (it) => void reopen(it)}
        reopening={reopening}
        disabled={state.resyncing}
      />
      {tab === "declined" && declined.hasNextPage && (
        <div className="mt-3 flex justify-center">
          <Button variant="secondary" loading={declined.isFetchingNextPage} onClick={() => void declined.fetchNextPage()}>
            Tampilkan lebih banyak
          </Button>
        </div>
      )}
      {tab === "declined" && declined.isError && (
        <p role="alert" className="mt-3 text-center text-sm font-semibold text-danger">
          {INTAKE_LOAD_FAILED}{" "}
          <button type="button" onClick={() => void declined.refetch()} className="underline">
            Coba lagi
          </button>
        </p>
      )}
    </>
  );

  const panel =
    loaded && itemKey ? (
      <ItemPanel itemKey={itemKey} project={state} onClose={closePanel} onOpenKey={openKey} intake={{ bar: barFor, inline: wide }} />
    ) : null;
  // Ditolak loads on its own after the tab switch: keep the split while it is in flight, so its rows do not make the
  // layout jump. isLoading, not isPending: a disabled query (no snapshot yet, or it failed) stays pending forever.
  const split = wide && (shown.length > 0 || panel !== null || (tab === "declined" && declined.isLoading));

  return (
    <div data-fills={wide || undefined} className={cn("flex flex-col gap-4", wide && "md:min-h-0 md:flex-1")}>
      <header className="flex shrink-0 flex-col gap-1">
        <h2 className="flex items-center gap-2 text-lg font-bold">
          <Inbox aria-hidden className="size-5 text-muted" />
          {INTAKE_TITLE}
        </h2>
        <p className="text-sm text-muted">{INTAKE_SUBTITLE}</p>
      </header>

      {!archived && (
        <QuickAdd
          label="Catat permintaan"
          placeholder={INTAKE_PLACEHOLDER}
          members={state.members}
          onSubmit={(text) => create(text, null)}
          disabled={!loaded || state.resyncing}
          inputRef={quickRef}
          className="w-full shrink-0 md:max-w-xl"
        />
      )}

      <div role="tablist" aria-label="Keadaan permintaan" className="flex shrink-0 gap-1 border-b border-border">
        {INTAKE_TABS.map((t) => {
          const on = t === tab;
          const n = count[t];
          return (
            <button
              key={t}
              ref={(el) => {
                tabRefs.current[t] = el;
              }}
              type="button"
              role="tab"
              id={`${tabsId}-${t}`}
              aria-selected={on}
              aria-controls={`${tabsId}-panel`}
              tabIndex={on ? 0 : -1}
              onKeyDown={onTabKey}
              onClick={() => setTab(t)}
              className={cn(
                "-mb-px inline-flex min-h-11 flex-1 items-center justify-center gap-1 whitespace-nowrap border-b-2 px-3 text-base font-semibold transition-colors duration-150 ease-out md:min-h-10 md:flex-none",
                on ? "border-accent-text text-text" : "border-transparent text-muted hover:border-border-strong hover:text-text",
              )}
            >
              <span className="tabular-nums">{n === null ? TAB_LABEL[t] : `${TAB_LABEL[t]} (${n})`}</span>
            </button>
          );
        })}
      </div>

      {/* An empty tab has nothing to filter (a filter set elsewhere still shows, so it can be cleared). */}
      {loaded &&
        (rows.length > 0 || filterActive) &&
        (narrow ? (
          <PhoneFilterBar spec={spec} onChange={setFilter} members={state.members} labels={state.labels} meId={me.id} shown={shown.length} noun="permintaan" />
        ) : (
          <FilterBar
            spec={spec}
            onChange={setFilter}
            members={state.members}
            labels={state.labels}
            meId={me.id}
            shown={shown.length}
            // Ditolak pages 50 at a time: while more pages wait, the total is not known.
            total={tab === "declined" && declined.hasNextPage ? null : rows.length}
            noun="permintaan"
          />
        ))}

      {/* The split only when there is something to pick or show: an empty, failed or filtered-out list uses the full width. */}
      <div className={cn(split && "grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(28rem,1.15fr)] gap-4")}>
        <div
          role="tabpanel"
          id={`${tabsId}-panel`}
          aria-labelledby={`${tabsId}-${tab}`}
          aria-busy={state.resyncing || undefined}
          className={cn("min-w-0", split && "min-h-0 overflow-y-auto", state.resyncing && "opacity-60")}
        >
          {listBody}
        </div>
        {split && (
          <div className="min-h-0 min-w-0">
            {panel ?? (
              <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border px-6 text-center text-sm text-muted">
                <Inbox aria-hidden className="size-6" />
                {/* Ditolak has been screened already. */}
                {tab === "declined" ? "Pilih permintaan untuk melihat detailnya." : "Pilih permintaan untuk melihat detail dan menyaringnya."}
              </div>
            )}
          </div>
        )}
      </div>
      {!wide && panel}

      {dialog?.kind === "accept" && (
        <AcceptDialog
          item={dialog.item}
          statuses={state.statuses}
          cycles={acceptCycles(state.cycles.values(), today)}
          onAccept={(input) => accept(dialog.item, input)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "decline" && (
        <DeclineDialog
          item={dialog.item}
          declinedBefore={priorDecline.known}
          checking={priorDecline.checking}
          onDecline={(input) => decline(dialog.item, input)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "duplicate" && (
        <DuplicateDialog
          item={dialog.item}
          project={project}
          items={boardItems}
          declinedBefore={priorDecline.known}
          checking={priorDecline.checking}
          onDuplicate={(input, target) => duplicate(dialog.item, input, target)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "date" && <SnoozeDateDialog itemKey={dialog.item.key} onSnooze={(until) => snooze(dialog.item, until)} onClose={() => setDialog(null)} />}
    </div>
  );
}
