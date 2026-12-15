"use client";

import { useInfiniteQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { Archive, Search } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";
import { ApiError } from "@/lib/api";
import { archivedOn, archivedQueryKey, archivePageMessage, fetchArchivedPage, unarchiveItem, type ArchivedPage } from "@/lib/archive";
import { showSnackbar } from "@/lib/snackbar";
import { deletedReason, type ProjectSync, type SyncEvent } from "@/lib/sync/ProjectSync";
import type { Item, Status } from "@/lib/types";
import { formatDayMonth } from "@/lib/wib";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Chip } from "@/components/ui/Chip";

/** The ids of every archived task in this project's cached lists. */
function cachedArchivedIds(qc: QueryClient, projectId: string): Set<string> {
  const ids = new Set<string>();
  for (const [, d] of qc.getQueriesData<InfiniteData<ArchivedPage>>({ queryKey: ["archived", projectId] })) {
    for (const p of d?.pages ?? []) for (const it of p.items) ids.add(it.id);
  }
  return ids;
}

/**
 * Whether an applied event makes the archive list stale: a reload (null), a
 * quiet bulk operation (project.resync), an archive, or any event about a task
 * the list shows (restored, deleted for good). `listed` is asked lazily.
 */
export function archiveListStale(e: SyncEvent | null, listed: () => ReadonlySet<string>): boolean {
  if (e === null || e.type === "project.resync") return true;
  if (e.type === "item.deleted" && deletedReason(e.payload) === "archived") return true;
  if (!e.type.startsWith("item.")) return false;
  const id = (e.payload as { id?: unknown } | null)?.id ?? e.entity_id;
  return typeof id === "string" && listed().has(id);
}

/** The api allows 60 searches a minute; typing waits this long before asking (F26). */
export const ARCHIVE_SEARCH_DEBOUNCE_MS = 250;
export const ARCHIVE_LOAD_FAILED = "Arsip tidak bisa dimuat.";

export interface ArchiveScreenProps {
  projectId: string;
  /** The project store (live): its events refresh the list (someone archived or restored a task). */
  sync: ProjectSync;
  statuses: Status[];
  /** An archived project: nothing can be restored from it (409 project_archived) until the project is. */
  projectArchived: boolean;
  /** Link of a row: the task's read-only panel. */
  hrefFor: (item: Item) => string;
  onOpen?: (item: Item) => void;
}

/**
 * Halaman Arsip (spec §5.3): "Cari di arsip", rows key · title · status ·
 * "Diarsipkan 3 Des" · Pulihkan, newest archive first, 50 a page. The data
 * lives in TanStack (["archived", projectId, q]), never in ProjectSync.
 */
export function ArchiveScreen({ projectId, sync, statuses, projectArchived, hrefFor, onOpen }: ArchiveScreenProps) {
  const searchId = useId();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), ARCHIVE_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  const list = useInfiniteQuery({
    queryKey: archivedQueryKey(projectId, q),
    queryFn: ({ pageParam, signal }) => fetchArchivedPage(projectId, q, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: ArchivedPage) => last.next_cursor ?? undefined,
    retry: (n, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && n < 1,
    refetchOnWindowFocus: false,
    // Coming back to the tab asks again: a task archived meanwhile (from the board, by someone else, or by the
    // automatic archive) is not told to this list while it is not on screen, and the app keeps queries fresh for 30 s.
    staleTime: 0,
  });

  // The list goes stale when a task is archived (item.deleted "archived"), when a listed task changes (restored:
  // item.created; deleted for good: item.deleted), and on a reload or a quiet bulk operation. A new task or a
  // change to a task on the board leaves it alone.
  useEffect(
    () =>
      sync.onApplied((e) => {
        if (archiveListStale(e, () => cachedArchivedIds(qc, projectId))) void qc.invalidateQueries({ queryKey: ["archived", projectId] });
      }),
    [sync, qc, projectId],
  );

  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const statusName = useMemo(() => new Map(statuses.map((s) => [s.id, s.name])), [statuses]);

  // Restored rows leave every cached list of this project at once; the item.created echo refetches them.
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  const restore = async (it: Item) => {
    if (restoring.has(it.id)) return;
    setRestoring((s) => new Set(s).add(it.id));
    const res = await unarchiveItem(it.id);
    setRestoring((s) => {
      const n = new Set(s);
      n.delete(it.id);
      return n;
    });
    if (!res.ok) return showSnackbar({ text: res.message, focusFallback: "[data-archive-search]" });
    qc.setQueriesData<InfiniteData<ArchivedPage>>({ queryKey: ["archived", projectId] }, (d) =>
      d && { ...d, pages: d.pages.map((p) => ({ ...p, items: p.items.filter((x) => x.id !== it.id) })) },
    );
    // Its row is gone: focus goes back to the search box once the snackbar closes.
    showSnackbar({ text: `${it.key} dipulihkan.`, focusFallback: "[data-archive-search]" });
  };

  const empty = list.isSuccess ? archivePageMessage(q, rows.length) : null;
  const failed = list.isError && rows.length === 0;

  return (
    <section aria-labelledby={`${searchId}-title`} className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <h2 id={`${searchId}-title`} className="flex items-center gap-2 text-lg font-bold">
          <Archive aria-hidden className="size-5 text-muted" />
          Arsip
        </h2>
        <div className="flex flex-col gap-1 md:w-80">
          <label htmlFor={searchId} className="sr-only">
            Cari di arsip
          </label>
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input
              id={searchId}
              type="search"
              data-archive-search=""
              value={text}
              placeholder="Cari di arsip"
              maxLength={200}
              autoComplete="off"
              onChange={(e) => setText(e.target.value)}
              className="min-h-11 w-full rounded-control border border-border-strong bg-surface pl-9 pr-3 text-base text-text placeholder:text-muted transition-colors duration-150 ease-out hover:border-muted md:min-h-10"
            />
          </div>
        </div>
      </div>

      {list.isPending ? (
        <div role="status" aria-busy="true" className="overflow-hidden rounded-card border border-border bg-surface">
          <span className="sr-only">Memuat arsip…</span>
          {[72, 56, 64, 48, 60].map((w, i) => (
            <div key={i} aria-hidden data-skeleton-row className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-b-0">
              <span className="h-4 w-14 rounded bg-muted/20 motion-safe:animate-pulse" />
              <span className="h-4 rounded bg-muted/20 motion-safe:animate-pulse" style={{ width: `${w}%` }} />
              <span className="ml-auto hidden h-8 w-20 rounded-control bg-muted/20 motion-safe:animate-pulse md:block" />
            </div>
          ))}
        </div>
      ) : failed ? (
        <LoadFailed title={ARCHIVE_LOAD_FAILED} onRetry={() => void list.refetch()} busy={list.isFetching} />
      ) : empty ? (
        <EmptyState role="status" icon={Archive} text={empty} />
      ) : (
        <>
          <ul aria-label="Task arsip" className="overflow-hidden rounded-card border border-border bg-surface">
            {rows.map((it) => {
              const day = archivedOn(it.archived_at);
              const busy = restoring.has(it.id);
              return (
                <li key={it.id} data-archived-row={it.key} className="flex items-center gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
                  {/* Phone: key · status on the first line, the title, then the date. md+: one row, key · title · status · date. */}
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 md:grid md:grid-cols-[8rem_minmax(0,1fr)_minmax(0,10rem)_8rem] md:gap-x-3">
                    <span title={it.key} className="order-1 whitespace-nowrap text-sm font-semibold tabular-nums text-muted md:order-none md:truncate">
                      {it.key}
                    </span>
                    <Link
                      href={hrefFor(it)}
                      title={it.title}
                      scroll={false}
                      onNavigate={
                        onOpen &&
                        ((e) => {
                          e.preventDefault();
                          onOpen(it);
                        })
                      }
                      className="order-3 min-w-0 basis-full break-words py-0.5 text-base font-semibold text-text hover:text-accent-text hover:underline md:order-none md:basis-auto md:truncate"
                    >
                      {it.title}
                    </Link>
                    <span className="order-2 min-w-0 md:order-none">
                      {statusName.get(it.status_id) && <Chip className="max-w-full truncate">{statusName.get(it.status_id)}</Chip>}
                    </span>
                    <span className="order-4 text-xs text-muted md:order-none md:text-sm">{day ? `Diarsipkan ${formatDayMonth(day)}` : null}</span>
                  </div>
                  {!projectArchived && (
                    <Button variant="secondary" loading={busy} onClick={() => void restore(it)} aria-label={`Pulihkan ${it.key}`} className="shrink-0">
                      Pulihkan
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {list.hasNextPage && (
            <div className="flex justify-center">
              <Button variant="secondary" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                Tampilkan lebih banyak
              </Button>
            </div>
          )}
          {list.isError && (
            <p role="alert" className="text-center text-sm font-semibold text-danger">
              {ARCHIVE_LOAD_FAILED}{" "}
              <button type="button" onClick={() => void list.refetch()} className="underline">
                Coba lagi
              </button>
            </p>
          )}
        </>
      )}
    </section>
  );
}
