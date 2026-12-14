import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { archivedProjectsKey, projectsKey } from "@/lib/queries";
import type { Project } from "@/lib/types";
import { useProjectByKey, type ProjectLookup } from "./routeProject";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const p = (id: string, key: string, archived_at: string | null = null): Project => ({
  id,
  key,
  name: `Proyek ${key}`,
  emoji: "",
  is_private: false,
  created_at: "2026-12-01T00:00:00Z",
  archived_at,
  auto_archive_days: null,
});

/** A promise the test resolves by hand, one per request path. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let seen: ProjectLookup["status"][];
beforeEach(() => {
  mocks.apiFetch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seen = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function Probe({ k, keep }: { k: string; keep?: boolean }) {
  const l = useProjectByKey(k, keep);
  seen.push(l.status);
  return <span>{l.status === "found" ? `${l.status}:${l.project.id}:${l.project.archived_at ? "arsip" : "aktif"}` : l.status}</span>;
}
const mount = (k: string, keep?: boolean) =>
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Probe k={k} keep={keep} />
      </QueryClientProvider>,
    ),
  );
// TanStack notifies observers on a timer (notifyManager): give it one.
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 10)));

describe("useProjectByKey", () => {
  test("archiving refetches both lists: the project stays found while the archived list has not answered yet", async () => {
    qc.setQueryData(projectsKey, [p("1", "BIL")]);
    qc.setQueryData(archivedProjectsKey, []);
    mount("BIL");
    expect(host.textContent).toBe("found:1:aktif");

    const active = deferred<Project[]>();
    const archived = deferred<Project[]>();
    mocks.apiFetch.mockImplementation((path: string) => (path.includes("archived=1") ? archived.promise : active.promise));
    seen = [];
    await act(async () => void qc.invalidateQueries({ queryKey: projectsKey }));
    // The active list answers first, without the project; the archived one is still in flight.
    await act(async () => active.resolve([]));
    await flush();
    expect(host.textContent).toBe("found:1:aktif");
    await act(async () => archived.resolve([p("1", "BIL", "2026-12-11T00:00:00Z")]));
    await flush();
    expect(host.textContent).toBe("found:1:arsip");
    expect(seen).not.toContain("missing");
  });

  test("the active list has no match and the archived list is still loading: pending, not missing", async () => {
    qc.setQueryData(projectsKey, [p("1", "BIL")]);
    const archived = deferred<Project[]>();
    mocks.apiFetch.mockImplementation(() => archived.promise);
    mount("ARS");
    expect(host.textContent).toBe("pending");
    await act(async () => archived.resolve([p("2", "ARS", "2026-12-11T00:00:00Z")]));
    await flush();
    expect(host.textContent).toBe("found:2:arsip");
    expect(seen).not.toContain("missing");
  });

  test("keep (an open page): a project that was taken away stays found; leaving the page shows it is missing", async () => {
    qc.setQueryData(projectsKey, [p("1", "BIL")]);
    qc.setQueryData(archivedProjectsKey, []);
    mount("BIL", true);
    mocks.apiFetch.mockResolvedValue([]);
    await act(async () => void qc.invalidateQueries({ queryKey: projectsKey }));
    await flush();
    expect(host.textContent).toBe("found:1:aktif");
    expect(seen).not.toContain("missing");
    mount("BIL");
    expect(host.textContent).toBe("missing");
    mount("LAIN", true);
    expect(host.textContent).toBe("missing");
  });

  test("in neither list once both answered: missing", async () => {
    qc.setQueryData(projectsKey, [p("1", "BIL")]);
    mocks.apiFetch.mockResolvedValue([]);
    mount("NOPE");
    await flush();
    expect(host.textContent).toBe("missing");
  });

  test("the active list failed and the key is not in the archived one: error (with a retry)", async () => {
    qc.setQueryData(archivedProjectsKey, []);
    mocks.apiFetch.mockRejectedValue(new Error("down"));
    mount("BIL");
    await flush();
    expect(host.textContent).toBe("error");
  });
});
