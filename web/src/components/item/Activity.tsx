"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { activityText, formatJakarta, relativeTime, sortActivity, type ActivityCtx } from "@/lib/activity";
import type { Activity as ActivityRow } from "@/lib/types";
import { useNow } from "@/lib/useNow";
import { Tooltip } from "@/components/ui/Tooltip";

/** Within this distance of the bottom counts as "at the bottom". */
const STICK_PX = 24;

/**
 * The item's activity, oldest first, newest at the bottom. New rows scroll
 * into view only when the reader was already at the bottom.
 */
export function Activity({
  rows,
  ctx,
  loading,
  unavailable = null,
  bare = false,
}: {
  rows: ActivityRow[];
  ctx: ActivityCtx;
  loading: boolean;
  /** Why the activity cannot load right now (offline); shown instead of "Memuat aktivitas…". */
  unavailable?: string | null;
  bare?: boolean;
}) {
  const now = useNow(30_000);
  const Wrap = bare ? "div" : "section";
  const sorted = useMemo(() => sortActivity(rows), [rows]);
  const scroller = useRef<HTMLOListElement>(null);
  const stuck = useRef(true);
  const seen = useRef(0);

  useLayoutEffect(() => {
    const first = seen.current === 0;
    seen.current = sorted.length;
    const el = scroller.current;
    // The first batch (and a re-seed) lands at the bottom; later rows only when the reader is there.
    if (el && (first || stuck.current)) el.scrollTop = el.scrollHeight;
  }, [sorted.length]);

  return (
    <Wrap aria-labelledby={bare ? undefined : "item-activity-title"} className="flex flex-col gap-2">
      {!bare && (
        <h3 id="item-activity-title" className="text-sm font-semibold text-text">
          Aktivitas
        </h3>
      )}
      {sorted.length === 0 ? (
        <p className="text-sm text-muted">{loading ? (unavailable ?? "Memuat aktivitas…") : "Belum ada aktivitas."}</p>
      ) : (
        <ol
          ref={scroller}
          aria-label="Daftar aktivitas"
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
          }}
          className="flex max-h-72 flex-col gap-2 overflow-y-auto rounded-control border border-border p-3"
        >
          {sorted.map((a) => (
            <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
              <span className="min-w-0 break-words text-text">{activityText(a, ctx)}</span>
              <Tooltip content={formatJakarta(a.created_at)}>
                <time dateTime={a.created_at} tabIndex={0} className="shrink-0 text-xs text-muted">
                  {relativeTime(a.created_at, now)}
                </time>
              </Tooltip>
            </li>
          ))}
        </ol>
      )}
    </Wrap>
  );
}
