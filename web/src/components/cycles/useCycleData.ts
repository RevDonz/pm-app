"use client";

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, apiFetch, newMutationId, WRITE_TIMEOUT_MS } from "@/lib/api";
import type { Burndown } from "@/lib/burndownGeometry";
import { burndownKey, progressKey, type CycleProgress } from "@/lib/cycles";
import type { ProjectSync, SyncEvent } from "@/lib/sync/ProjectSync";
import type { ModuleProgress } from "@/lib/modules";
import type { Cycle } from "@/lib/types";

// REST around the cycles (spec §5.7). The cycles themselves live in the project
// store (snapshot + cycle.* events); writes rely on that echo (no ConfirmedDTO
// case, web-notes "From T24"). Progress and burndown are TanStack caches that
// go stale with the store's events.

const TIMEOUT_MS = WRITE_TIMEOUT_MS;

/** GET /api/projects/{id}/progress: the cycle cards and (T33) the module cards share one answer. */
export interface ProgressAnswer {
  cycles: CycleProgress[];
  modules?: ModuleProgress[];
}

export function useCycleProgress(projectId: string, today: string, enabled: boolean) {
  return useQuery({
    queryKey: [...progressKey(projectId), today],
    queryFn: ({ signal }) => apiFetch<ProgressAnswer>(`/api/projects/${encodeURIComponent(projectId)}/progress`, { signal }),
    enabled,
    placeholderData: keepPreviousData,
    // Only pages that show it listen for the events that change it (useCycleInvalidation): ask again on opening.
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
}

/** metric null: the api's default (points when a task in scope has points, else count). */
export function useBurndown(cycleId: string, metric: "points" | "count" | null, today: string, enabled: boolean) {
  return useQuery({
    queryKey: [...burndownKey(cycleId, metric ?? "default"), today],
    queryFn: ({ signal }) =>
      apiFetch<Burndown>(`/api/cycles/${encodeURIComponent(cycleId)}/burndown${metric ? `?metric=${metric}` : ""}`, { signal }),
    enabled,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: (n, err) => !(err instanceof ApiError && err.status === 404) && n < 1,
  });
}

/**
 * The cycle's scope in tasks now (the cycle page's "N task lain … diarsipkan" note). The chart's default answer
 * is reused when it already is in tasks (same query key: one request); otherwise ?metric=count, shared with the
 * chart once the user picks Jumlah task.
 *
 * Each new answer (`dataUpdatedAt` changed, not a placeholder, not being replaced) is recorded with the list's
 * length at the moment it arrived (`listed`). A count is returned only while the list still has that length:
 * - a refetch with the list unchanged keeps the note (no blink after every item event);
 * - a task that leaves the cycle shrinks the list at once, ~400 ms before the refetch even starts
 *   (useCycleInvalidation's settle window): nothing is returned until the new answer, never a false number.
 */
export function useCycleCount(cycleId: string, today: string, enabled: boolean, listed: number): { scope: number | null; settled: boolean } {
  const byDefault = useBurndown(cycleId, null, today, enabled);
  const reuse = byDefault.data?.metric === "count";
  const byCount = useBurndown(cycleId, "count", today, enabled && !!byDefault.data && !reuse);
  const q = reuse ? byDefault : byCount;
  const usable = !!q.data && (reuse || q.data.metric === "count") && !q.isPlaceholderData && !q.isFetching;
  // State derived during render (React's documented pattern for values from earlier renders).
  const [rec, setRec] = useState<{ cycleId: string; at: number; scope: number; listed: number } | null>(null);
  const isNew = usable && (rec?.cycleId !== cycleId || rec.at !== q.dataUpdatedAt);
  if (isNew) setRec({ cycleId, at: q.dataUpdatedAt, scope: q.data!.current.scope, listed });
  const now = isNew ? { cycleId, scope: q.data!.current.scope, listed } : rec;
  if (enabled && now?.cycleId === cycleId && now.listed === listed) return { scope: now.scope, settled: true };
  return { scope: null, settled: false };
}

/**
 * What an applied event may make stale: "all" (the progress bars and every
 * burndown) for item moves and edits, cycle writes, intake and a reload;
 * "progress" for module writes (a module is in no burndown); null otherwise.
 */
export function invalidationScope(e: SyncEvent | null): "all" | "progress" | null {
  if (e === null || e.type.startsWith("item.") || e.type.startsWith("cycle.") || e.type.startsWith("intake.") || e.type === "project.resync") return "all";
  if (e.type.startsWith("module.")) return "progress";
  return null;
}

const SETTLE_MS = 400;

/**
 * Marks the project's progress (and, unless the burst held only module
 * events, the burndown of every cycle of the project) stale when applied
 * events may change them, once per burst (a bulk carry-over sends many events).
 */
export function useCycleInvalidation(sync: ProjectSync, projectId: string) {
  const qc = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let burndowns = false;
    const off = sync.onApplied((e) => {
      const scope = invalidationScope(e);
      if (!scope) return;
      if (scope === "all") burndowns = true;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void qc.invalidateQueries({ queryKey: progressKey(projectId) });
        if (burndowns) {
          // Only this project's cycles: another project's open burndown is not touched by these events.
          const mine = sync.getState().cycles;
          void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "burndown" && mine.has(String(q.queryKey[1])) });
        }
        burndowns = false;
      }, SETTLE_MS);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [sync, projectId, qc]);
}

export interface CycleBody {
  name?: string;
  goal?: string | null;
  start_date?: string;
  end_date?: string;
}

export function createCycle(projectId: string, body: CycleBody): Promise<Cycle> {
  return apiFetch<Cycle>(`/api/projects/${encodeURIComponent(projectId)}/cycles`, { method: "POST", mutationId: newMutationId(), timeoutMs: TIMEOUT_MS, json: body });
}

export function patchCycle(id: string, body: CycleBody): Promise<Cycle> {
  return apiFetch<Cycle>(`/api/cycles/${encodeURIComponent(id)}`, { method: "PATCH", mutationId: newMutationId(), timeoutMs: TIMEOUT_MS, json: body });
}

/** DELETE; a 404 means a retried delete already went through (web-notes "Cycles (T32)"). */
export async function deleteCycle(id: string, mutationId: string): Promise<void> {
  try {
    await apiFetch<void>(`/api/cycles/${encodeURIComponent(id)}`, { method: "DELETE", mutationId, timeoutMs: TIMEOUT_MS });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return;
    throw err;
  }
}

/** POST carry-over: {moved}; a retry after success answers {moved: 0}. */
export function carryOver(id: string, toCycleId: string, mutationId: string): Promise<{ moved: number }> {
  return apiFetch<{ moved: number }>(`/api/cycles/${encodeURIComponent(id)}/carry-over`, {
    method: "POST",
    mutationId,
    timeoutMs: TIMEOUT_MS,
    json: { to_cycle_id: toCycleId },
  });
}
