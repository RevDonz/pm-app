import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { burndownKey, progressKey } from "@/lib/cycles";
import type { ProjectSync, SyncEvent } from "@/lib/sync/ProjectSync";
import { useCycleInvalidation } from "./useCycleData";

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
