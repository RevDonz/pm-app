import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { lookupKey, useItemLookup, useItemsById, type LookupState } from "./lookup";
import { lookupQueryKey } from "./search";
import { ProjectSync } from "./sync/ProjectSync";
import type { Item, Project, Snapshot } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project: Project = { id: "p1", key: "TK", name: "Toko", emoji: "🛒", is_private: false, created_at: "2026-12-01T00:00:00Z" };
const ref = { id: "p1", key: "TK", name: "Toko", emoji: "🛒" };

function item(n: number, over: Partial<Item> = {}): Item {
  return {
    id: `i${n}`, project_id: "p1", number: n, key: `TK-${n}`, type: "task", title: `Task ${n}`, status_id: "s1", priority: "none",
    sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u", requester: null, bug: null, version: 1,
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
  const before = sync.getState().items;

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
  // ... and never in the store.
  const after = sync.getState();
  expect(after.items).toBe(before);
  expect([...after.items.keys()]).toEqual(["i1"]);
  expect(after.intake.size).toBe(0);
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
