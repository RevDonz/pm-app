import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LOOKUP_BY_ID_MAX, lookupIdQueryKey, lookupIdsOf, lookupKey, useItemLookup, useItemsById, useLookupInvalidation, type LookupState } from "./lookup";
import { lookupQueryKey } from "./search";
import { ProjectSync } from "./sync/ProjectSync";
import type { Item, Project, Snapshot } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "🛒", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const ref = { id: "p1", key: "TK", name: "Toko", emoji: "🛒" };

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `TK-${n}`, type: "task", title: `Task ${n}`, status_id: "s1", priority: "none",
    sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, requesters: [], bug: null, version: 1,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}

test("lookupKey asks GET /api/items/lookup with the upper-cased key", async () => {
  const archived = { ...item(7, { archived_at: "2026-12-11T00:00:00Z" }), description: null };
  fetchMock.mockResolvedValue(json({ item: archived, project: ref }));
  const r = await lookupKey("tk-7");
  expect(fetchMock.mock.calls[0][0]).toBe("/api/items/lookup?key=TK-7");
  expect(r.item.key).toBe("TK-7");
});

test("lookup results never enter ProjectSync base.items", async () => {
  const sync = new ProjectSync("p1", "u-me");
  const snap: Snapshot = { project, statuses: [], labels: [], members: [], items: [item(1)], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot;
  sync.setSnapshot(snap);

  const archived = { ...item(7, { archived_at: "2026-12-11T00:00:00Z" }), description: null };
  const declined = { ...item(9, { intake_state: "declined" }), description: null };
  fetchMock.mockImplementation(async (url: string) => {
    if (url === "/api/items/lookup?key=TK-7") return json({ item: archived, project: ref });
    if (url === "/api/items/i9") return json({ item: declined, comments: [], activity: [] });
    return json({ error: { code: "item_not_found", message: "Task tidak ditemukan" } }, 404);
  });

  let byKey!: LookupState;
  let byId!: ReturnType<typeof useItemsById>;
  function Probe() {
    byKey = useItemLookup("TK-7");
    byId = useItemsById(["i9"], ref);
    return null;
  }
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await settle();

  expect(byKey.data?.item.id).toBe("i7");
  expect(byId.get("i9")?.intake_state).toBe("declined");
  // Kept in the TanStack cache under the one lookup key (a by-id answer is filed under its key too) ...
  expect(qc.getQueryData(lookupQueryKey("TK-7"))).toMatchObject({ item: { id: "i7" } });
  expect(qc.getQueryData(lookupQueryKey("TK-9"))).toMatchObject({ item: { id: "i9" }, project: ref });
  // ... and never in the store, even after the panel seeds the looked-up task's comments and activity (a publish).
  sync.seedItemDetail("i7", {
    comments: [{ id: "c1", item_id: "i7", kind: "comment", author_user_id: "u", requester_name: null, body: null, body_text: "x", created_at: "2026-12-11T00:00:00Z", version: 1 } as never],
    activity: [],
  });
  const after = sync.getState();
  expect(after.comments.get("c1")).toBeDefined(); // the seed did publish
  expect([...after.items.keys()]).toEqual(["i1"]);
  expect([...after.intake.keys()]).toEqual([]);
  expect(after.items.has("i7") || after.items.has("i9")).toBe(false);
});

test("events touching an item make its lookup copies stale (by key and by id); a new snapshot, all of the project's", async () => {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [item(1)], relations: [], seq: 1, protocol: 3 } as unknown as Snapshot);
  qc.setQueryData(lookupQueryKey("TK-7"), { item: item(7), project: ref });
  qc.setQueryData(lookupIdQueryKey("i7"), { item: item(7), project: ref });
  qc.setQueryData(lookupQueryKey("TK-8"), { item: item(8), project: ref });
  qc.setQueryData(lookupQueryKey("XX-1"), { item: item(1, { id: "x1", project_id: "p2" }), project: { ...ref, id: "p2", key: "XX" } });
  // By id: one of this project's (not touched by an event), one of another project's (another open board's ends).
  qc.setQueryData(lookupIdQueryKey("i9"), { item: item(9), project: ref });
  qc.setQueryData(lookupIdQueryKey("x2"), { item: item(2, { id: "x2", project_id: "p2" }), project: { ...ref, id: "p2", key: "XX" } });
  // A by-id entry that failed (no data): taken as this project's, asked again on a snapshot.
  await qc.prefetchQuery({ queryKey: lookupIdQueryKey("i404"), queryFn: () => Promise.reject(new Error("gone")), retry: false });
  const stale = (k: readonly unknown[]) => qc.getQueryState(k)?.isInvalidated ?? false;
  function Probe() {
    useLookupInvalidation(sync);
    return null;
  }
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    ),
  );

  const e = (seq: number, type: string, payload: unknown) => ({ seq, type, entity_id: null, version: 2, client_mutation_id: null, actor_user_id: "u", payload });
  act(() => sync.onEvent(e(2, "intake.updated", { ...item(7), intake_state: "declined", version: 2 })));
  expect(stale(lookupQueryKey("TK-7"))).toBe(true);
  expect(stale(lookupIdQueryKey("i7"))).toBe(true);
  expect(stale(lookupQueryKey("TK-8"))).toBe(false);

  expect(lookupIdsOf(e(3, "relation.created", { id: "r", from_item_id: "i8", to_item_id: "i1" }))).toEqual(["i8", "i1"]);
  expect(lookupIdsOf(e(3, "relation.deleted", { id: "r" }))).toEqual([]);
  expect(lookupIdsOf(e(3, "item.deleted", { id: "i8", reason: "archived" }))).toEqual(["i8"]);

  // A reload: every copy of this project goes stale, another project's stays.
  sync.beginResync();
  act(() => sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [item(1)], relations: [], seq: 5, protocol: 3 } as unknown as Snapshot));
  expect(stale(lookupQueryKey("TK-8"))).toBe(true);
  expect(stale(lookupIdQueryKey("i9"))).toBe(true);
  expect(stale(lookupQueryKey("XX-1"))).toBe(false);
  expect(stale(lookupIdQueryKey("x2"))).toBe(false);
  expect(stale(lookupIdQueryKey("i404"))).toBe(true);
});

test("useItemsById asks for at most 20 ends at once (LOOKUP_BY_ID_MAX); the rest stay unresolved", async () => {
  fetchMock.mockImplementation((url: string) => {
    const id = decodeURIComponent(url.split("/").pop()!);
    return Promise.resolve(json({ item: { ...item(Number(id.slice(1)), { id }), description: null, comments: [], activity: [] } }));
  });
  const ids = Array.from({ length: 25 }, (_, i) => `i${i + 1}`);
  let got!: Map<string, Item>;
  function Probe() {
    got = useItemsById(ids, ref);
    return null;
  }
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await settle();
  expect(LOOKUP_BY_ID_MAX).toBe(20);
  expect(fetchMock).toHaveBeenCalledTimes(20);
  expect(got.size).toBe(20);
  expect(got.has("i21")).toBe(false);
});

test("useItemLookup: a 404 is 'missing' (no retry); a malformed key asks nothing", async () => {
  fetchMock.mockResolvedValue(json({ error: { code: "item_not_found", message: "Task tidak ditemukan" } }, 404));
  let a!: LookupState;
  let b!: LookupState;
  function Probe() {
    a = useItemLookup("PRIV-1");
    b = useItemLookup("bukan kunci");
    return null;
  }
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await settle();
  expect(a.status).toBe("missing");
  expect(b.status).toBe("missing");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
