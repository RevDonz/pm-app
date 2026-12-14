"use client";

import { FileText, Mail } from "lucide-react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ApiError, apiFetch, newMutationId } from "@/lib/api";
import { formatWhen, groupByTarget, mergeLive, notificationHref, notificationText } from "@/lib/inbox";
import { notificationStore, useNotifications } from "@/lib/sync/notifications";
import type { Notification, UnreadCount } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";

const PAGE = 50;

/** GET /api/notifications */
interface NotificationPage {
  notifications: Notification[];
  /** Non-null whenever the page is full (the last page may then be empty). */
  next_cursor?: string | null;
}

export default function InboxPage() {
  const first = useQuery({
    queryKey: ["notifications", "first"],
    queryFn: () => apiFetch<NotificationPage>(`/api/notifications?limit=${PAGE}`),
    gcTime: 0, // a fresh page every visit
    refetchOnWindowFocus: false,
  });
  const [older, setOlder] = useState<Notification[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined); // undefined: still the first page
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(new Set());
  const [markError, setMarkError] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
  const { latest: live, unreadCount } = useNotifications();

  const list = useMemo(() => {
    const head = first.data?.notifications ?? [];
    const have = new Set(head.map((n) => n.id));
    return [...head, ...older.filter((n) => !have.has(n.id))];
  }, [first.data, older]);
  const state: "loading" | "ready" | "error" = first.isPending ? "loading" : first.isError ? "error" : "ready";
  const cursor = olderCursor === undefined ? (first.data?.next_cursor ?? null) : olderCursor;
  const hasMore = cursor !== null;

  async function loadMore() {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const { notifications: rows, next_cursor } = await apiFetch<NotificationPage>(
        `/api/notifications?limit=${PAGE}&cursor=${encodeURIComponent(cursor)}`,
      );
      setOlder((cur) => [...cur, ...rows]);
      setOlderCursor(next_cursor ?? null);
    } catch (err) {
      setMoreError(err instanceof ApiError ? err.message : "Gagal memuat.");
    } finally {
      setLoadingMore(false);
    }
  }

  const all = useMemo(() => mergeLive(list, live), [list, live]);
  const groups = useMemo(() => groupByTarget(all), [all]);
  const isUnread = (n: Notification) => n.read_at === null && !readIds.has(n.id);
  const unread = all.filter(isUnread).length;

  async function markRead(ids: string[] | "all") {
    const body = ids === "all" ? { all: true } : { ids };
    const res = await apiFetch<UnreadCount>("/api/notifications/read", {
      method: "POST",
      json: body,
      mutationId: newMutationId(),
    });
    notificationStore.setUnreadCount(res.unread_count);
  }

  async function markAll() {
    if (marking) return;
    setMarking(true);
    setMarkError(null);
    try {
      await markRead("all");
      setReadIds(new Set(all.map((n) => n.id)));
    } catch (err) {
      setMarkError(err instanceof ApiError ? err.message : "Gagal menandai dibaca.");
    } finally {
      setMarking(false);
    }
  }

  function open(n: Notification) {
    if (!isUnread(n)) return;
    setReadIds((cur) => new Set(cur).add(n.id));
    markRead([n.id]).catch(() => {
      // Not marked on the server: show it unread again so the state does not lie.
      setReadIds((cur) => {
        const next = new Set(cur);
        next.delete(n.id);
        return next;
      });
    });
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Inbox</h1>
        <Button variant="secondary" onClick={markAll} loading={marking} disabled={unread === 0 && unreadCount === 0 && state === "ready"}>
          Tandai semua dibaca
        </Button>
      </header>

      {markError && (
        <p role="alert" className="rounded-control bg-danger-bg px-3 py-2 text-sm font-semibold text-danger">
          {markError}
        </p>
      )}

      {state === "loading" && (
        <p role="status" className="py-8 text-center text-muted">
          Memuat notifikasi…
        </p>
      )}

      {state === "error" && (
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <p role="alert" className="font-semibold text-danger">
            {first.error instanceof ApiError ? first.error.message : "Terjadi kesalahan."}
          </p>
          <Button onClick={() => void first.refetch()}>Coba lagi</Button>
        </div>
      )}

      {state === "ready" && groups.length === 0 && (
        <p className="py-12 text-center text-muted">Belum ada notifikasi.</p>
      )}

      {state === "ready" && groups.length > 0 && (
        <ul className="flex flex-col gap-3" aria-label="Notifikasi">
          {groups.map((g) => (
            <li key={g.id} className="overflow-hidden rounded-card border border-border bg-surface">
              <h2 className="flex flex-wrap items-baseline gap-x-2 border-b border-border px-4 py-2 text-sm">
                {g.target === "page" ? (
                  <span className="self-center">
                    <FileText aria-hidden className="size-4 text-muted" />
                    <span className="sr-only">Halaman </span>
                  </span>
                ) : (
                  <span className="font-semibold text-muted">{g.itemKey}</span>
                )}
                <span className="min-w-0 flex-1 truncate font-semibold">{g.title}</span>
              </h2>
              <ul>
                {g.rows.map((n) => {
                  const unreadRow = isUnread(n);
                  const reply = n.kind === "requester_replied";
                  return (
                    <li key={n.id} className="border-b border-border last:border-b-0">
                      <Link
                        href={g.target === "page" ? g.href : notificationHref(n)}
                        onClick={() => open(n)}
                        className={cn(
                          "flex min-h-11 items-start gap-3 px-4 py-3 hover:bg-bg",
                          reply && "bg-accent/10",
                          unreadRow ? "font-bold" : "font-normal text-muted",
                        )}
                      >
                        <span className="mt-1.5 flex size-4 shrink-0 items-center justify-center" aria-hidden={!unreadRow}>
                          {unreadRow && (
                            <>
                              <span aria-hidden className="size-2.5 rounded-full bg-accent-text" />
                              <span className="sr-only">Belum dibaca</span>
                            </>
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex items-center gap-2 text-base">
                            {reply && <Mail aria-hidden className="size-4 shrink-0 text-accent-text" />}
                            <span>{notificationText(n)}</span>
                          </span>
                          {n.excerpt && (
                            <span className="line-clamp-2 text-sm font-normal text-muted">{n.excerpt}</span>
                          )}
                          <time dateTime={n.created_at} className="text-xs font-normal text-muted">
                            {formatWhen(n.created_at)}
                          </time>
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      )}

      {state === "ready" && hasMore && (
        <div className="flex flex-col items-center gap-2">
          {moreError && (
            <p role="alert" className="text-sm font-semibold text-danger">
              {moreError}
            </p>
          )}
          <Button variant="secondary" onClick={() => void loadMore()} loading={loadingMore}>
            Muat lebih banyak
          </Button>
        </div>
      )}
    </div>
  );
}
