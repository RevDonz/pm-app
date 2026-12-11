import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { burndownKey, progressKey } from "@/lib/cycles";
import type { ProjectSync, SyncEvent } from "@/lib/sync/ProjectSync";
import { useCycleCount, useCycleInvalidation } from "./useCycleData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

test("an item event makes this project's burndowns stale, not another project's (M12)", () => {
  let applied: ((e: SyncEvent | null) => void) | null = null;
  const sync = {
    projectId: "p1",
    onApplied: (cb: (e: SyncEvent | null) => void) => {
      applied = cb;
      return () => {};
    },
    getState: () => ({ cycles: new Map([["c1", { id: "c1" }]]) }),
  } as unknown as ProjectSync;
  const qc = new QueryClient();
  const mine = [...burndownKey("c1", "points"), "2026-12-12"];
  const theirs = [...burndownKey("c-other", "points"), "2026-12-12"];
  qc.setQueryData(mine, { days: [] });
  qc.setQueryData(theirs, { days: [] });
  qc.setQueryData([...progressKey("p1"), "2026-12-12"], { cycles: [] });

  function Probe() {
    useCycleInvalidation(sync, "p1");
    return null;
  }
  act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
  act(() => applied!({ type: "item.updated", payload: { id: "i1" } } as SyncEvent));
  act(() => vi.advanceTimersByTime(500));

  expect(qc.getQueryState(mine)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(theirs)?.isInvalidated).toBe(false);
  expect(qc.getQueryState([...progressKey("p1"), "2026-12-12"])?.isInvalidated).toBe(true);
});

const answer = (metric: "points" | "count", scope: number) =>
  new Response(JSON.stringify({ metric, days: [], current: { scope, remaining: scope, done: 0 } }), { status: 200, headers: { "Content-Type": "application/json" } });

function countProbe(seen: { scope: number | null; settled: boolean }[]) {
  return function Probe({ listed = 3 }: { listed?: number }) {
    seen.push(useCycleCount("c1", "2026-12-12", true, listed));
    return null;
  };
}

test("useCycleCount reuses the chart's default answer when it is already in tasks: one request, no ?metric=count", async () => {
  vi.useRealTimers();
  const fetchMock = vi.fn(async () => answer("count", 7));
  vi.stubGlobal("fetch", fetchMock);
  const seen: { scope: number | null; settled: boolean }[] = [];
  const Probe = countProbe(seen);
  act(() => root.render(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>));
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 7, settled: true }));
  expect(fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual(["/api/cycles/c1/burndown"]);
  // Not settled before the answer: the note waits.
  expect(seen[0]).toEqual({ scope: null, settled: false });
  vi.unstubAllGlobals();
});

test("useCycleCount asks ?metric=count when the default answer is in points", async () => {
  vi.useRealTimers();
  const fetchMock = vi.fn(async (url: string) => (url.endsWith("?metric=count") ? answer("count", 5) : answer("points", 13)));
  vi.stubGlobal("fetch", fetchMock);
  const seen: { scope: number | null; settled: boolean }[] = [];
  const Probe = countProbe(seen);
  act(() => root.render(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>));
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 5, settled: true }));
  expect(fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual(["/api/cycles/c1/burndown", "/api/cycles/c1/burndown?metric=count"]);
  // The points answer is never taken for a task count.
  expect(seen.some((x) => x.scope === 13)).toBe(false);
  vi.unstubAllGlobals();
});

test("useCycleCount keeps the last settled count while a refetch runs (the note does not blink after every item event)", async () => {
  vi.useRealTimers();
  let hold: (() => void) | null = null;
  let calls = 0;
  const fetchMock = vi.fn(async () => {
    calls++;
    if (calls === 1) return answer("count", 7);
    await new Promise<void>((r) => (hold = r));
    return answer("count", 8);
  });
  vi.stubGlobal("fetch", fetchMock);
  const qc = new QueryClient();
  const seen: { scope: number | null; settled: boolean }[] = [];
  const Probe = countProbe(seen);
  act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 7, settled: true }));
  const from = seen.length;
  await act(async () => void qc.invalidateQueries({ queryKey: burndownKey("c1", "default") }));
  await vi.waitFor(() => expect(hold).not.toBeNull());
  // Let the "fetching" state render (TanStack notifies on a 0 ms timer).
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  expect(seen.length).toBeGreaterThan(from);
  // During the refetch: still the last settled 7, never "not settled".
  expect(seen.slice(from)).toEqual(seen.slice(from).map(() => ({ scope: 7, settled: true })));
  await act(async () => hold!());
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 8, settled: true }));
  vi.unstubAllGlobals();
});

test("useCycleCount, in the real order: the list shrinks, the settle window, the refetch, the answer: never a false count", async () => {
  vi.useRealTimers();
  let hold: (() => void) | null = null;
  let calls = 0;
  const fetchMock = vi.fn(async () => {
    calls++;
    // 4 in scope, 3 listed: 1 archived. Then a task leaves the cycle: 3 in scope, 2 listed: still 1 archived.
    if (calls === 1) return answer("count", 4);
    await new Promise<void>((r) => (hold = r));
    return answer("count", 3);
  });
  vi.stubGlobal("fetch", fetchMock);
  const qc = new QueryClient();
  const seen: { scope: number | null; settled: boolean }[] = [];
  const Probe = countProbe(seen);
  const render = (listed: number) => act(() => root.render(<QueryClientProvider client={qc}><Probe listed={listed} /></QueryClientProvider>));
  render(3);
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 4, settled: true }));

  // 1. The store drops the task at once; the refetch waits for the settle window (no fetch yet).
  render(2);
  expect(calls).toBe(1);
  expect(seen.at(-1)).toEqual({ scope: null, settled: false }); // 4 − 2 would read "2 task lain … diarsipkan"
  // 2. The refetch runs.
  await act(async () => void qc.invalidateQueries({ queryKey: burndownKey("c1", "default") }));
  await vi.waitFor(() => expect(hold).not.toBeNull());
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  expect(seen.at(-1)).toEqual({ scope: null, settled: false });
  // 3. The answer: the right count again.
  await act(async () => hold!());
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ scope: 3, settled: true }));
  vi.unstubAllGlobals();
});
