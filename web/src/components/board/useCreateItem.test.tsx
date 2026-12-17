import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { stakeholdersKey } from "@/lib/stakeholders";
import { ProjectSync, type SyncEvent } from "@/lib/sync/ProjectSync";
import type { Item, Project, Snapshot } from "@/lib/types";
import { isTempItem, useCreateItem } from "./useCreateItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("@/lib/user-context", () => ({ useUser: () => ({ id: "u-me" }) }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };

function item(id: string, over: Partial<Item> = {}): Item {
  return {
    id, project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "t", has_description: false, description_rev: 0, status_id: "s-todo",
    priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
    requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function setup(items: Item[] = [], extra: Partial<Snapshot> = {}) {
  const sync = new ProjectSync("p1", "u-me");
  const snap: Snapshot = {
    ...extra,
    project,
    statuses: [{ id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" }],
    labels: [],
    members: [{ id: "u-rd", name: "RD", handle: "rd", avatar_color: "#000", role: "member" }],
    items,
    seq: 10,
  };
  sync.setSnapshot(snap);
  return sync;
}

let host: HTMLDivElement;
let root: Root;
let create: ReturnType<typeof useCreateItem>;

function mount(sync: ProjectSync, onCreated?: (item: Item) => void) {
  function Probe() {
    create = useCreateItem(project, sync, onCreated);
    return null;
  }
  act(() => root.render(<Probe />));
}

beforeEach(() => {
  mocks.apiFetch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const ids = (s: ProjectSync) => [...s.getState().items.values()].map((i) => i.id);

describe("quick-add create", () => {
  test("req: of a stakeholder carries the stakeholder's name", async () => {
    const qc = new QueryClient();
    qc.setQueryData(stakeholdersKey, [{ id: "s1", name: "Budi Santoso", email: "bs01@kantor.id" }]);
    const sync = setup();
    function Probe() {
      create = useCreateItem(project, sync);
      return null;
    }
    act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
    let temp: Item | undefined;
    mocks.apiFetch.mockImplementation(async () => {
      temp = [...sync.getState().items.values()].find((i) => i.id.startsWith("tmp-"));
      throw new ApiError(422, "x", "x");
    });
    await create("Cetak req:BS01@kantor.id", "s-todo");
    expect(mocks.apiFetch.mock.calls[0][1].json).toMatchObject({ requesters: [{ name: "Budi Santoso", email: "bs01@kantor.id" }] });
    expect(mocks.apiFetch.mock.calls[0][1].json).not.toHaveProperty("requester_email");
    expect(temp?.requester?.name).toBe("Budi Santoso");
    await create("Cetak req:lain@kantor.id", "s-todo");
    expect(mocks.apiFetch.mock.calls[1][1].json.requesters).toEqual([{ name: "", email: "lain@kantor.id" }]);
  });

  test("a sub-task sends parent_id and no cycle_id; the temporary card guesses the parent's open cycle only", async () => {
    const cycle = (id: string, end: string) => ({ id, project_id: "p1", name: id, goal: null, start_date: "2020-01-01", end_date: end, version: 1, created_at: "2020-01-01T00:00:00Z" });
    const sync = setup([item("parent", { cycle_id: "c-open" }), item("old", { cycle_id: "c-ended" })], {
      protocol: 3,
      cycles: [cycle("c-open", "2999-12-31"), cycle("c-ended", "2020-01-31")],
    });
    mount(sync);
    let temp: Item | undefined;
    mocks.apiFetch.mockImplementation(async () => {
      temp = [...sync.getState().items.values()].find((i) => i.id.startsWith("tmp-"));
      throw new ApiError(422, "invalid_parent", "Sub-task tidak bisa punya sub-task.");
    });
    expect(await create("Anak", "s-todo", { parent_id: "parent" })).toBe("Sub-task tidak bisa punya sub-task.");
    const body = mocks.apiFetch.mock.calls[0][1].json;
    expect(body.parent_id).toBe("parent");
    expect("cycle_id" in body).toBe(false); // the server copies the parent's cycle (ruling B3)
    expect(temp?.parent_id).toBe("parent");
    expect(temp?.cycle_id).toBe("c-open");

    await create("Anak lama", "s-todo", { parent_id: "old" });
    expect(temp?.parent_id).toBe("old");
    expect(temp?.cycle_id).toBeUndefined(); // an ended cycle is not inherited (F31)
  });

  test("the quick add on a cycle's page sends cycle_id; the temporary card is in the cycle at once", async () => {
    const sync = setup([], { protocol: 3 });
    mount(sync);
    let temp: Item | undefined;
    mocks.apiFetch.mockImplementation(async () => {
      temp = [...sync.getState().items.values()].find((i) => i.id.startsWith("tmp-"));
      throw new ApiError(422, "invalid_cycle", "Siklus tidak valid.");
    });
    expect(await create("Di sprint", "s-todo", { cycle_id: "c-1" })).toBe("Siklus tidak valid.");
    expect(mocks.apiFetch.mock.calls[0][1].json.cycle_id).toBe("c-1");
    expect(temp?.cycle_id).toBe("c-1");
  });

  test("a Kalender day's quick add sends due_date; the temporary chip is on that day at once; the same text on another day is another task", async () => {
    const sync = setup();
    mount(sync);
    let temp: Item | undefined;
    mocks.apiFetch.mockImplementation(async () => {
      temp = [...sync.getState().items.values()].find((i) => i.id.startsWith("tmp-"));
      throw new ApiError(0, "timeout", "Tidak dapat terhubung ke server");
    });
    await create("Rapat", "s-todo", { due_date: "2026-12-22" });
    expect(mocks.apiFetch.mock.calls[0][1].json.due_date).toBe("2026-12-22");
    expect(temp?.due_date).toBe("2026-12-22");
    // Its outcome is unknown: the same day reuses the mutation id, another day does not.
    await create("Rapat", "s-todo", { due_date: "2026-12-23" });
    await create("Rapat", "s-todo", { due_date: "2026-12-22" });
    const sent = mocks.apiFetch.mock.calls.map((c) => [c[1].json.due_date, c[1].mutationId]);
    const id = (due: string) => [...new Set(sent.filter((x) => x[0] === due).map((x) => x[1]))];
    expect(id("2026-12-22")).toHaveLength(1);
    expect(id("2026-12-23")).toHaveLength(1);
    expect(id("2026-12-22")).not.toEqual(id("2026-12-23"));

    await create("Tanpa tenggat", "s-todo");
    expect("due_date" in mocks.apiFetch.mock.calls.at(-1)![1].json).toBe(false);
  });

  test("the quick add on a module's page sends module_ids; the temporary card is in the module at once", async () => {
    const sync = setup([], { protocol: 3 });
    mount(sync);
    let temp: Item | undefined;
    mocks.apiFetch.mockImplementation(async () => {
      temp = [...sync.getState().items.values()].find((i) => i.id.startsWith("tmp-"));
      throw new ApiError(422, "invalid_module", "Modul tidak valid.");
    });
    expect(await create("Di modul", "s-todo", { module_id: "m-1" })).toBe("Modul tidak valid.");
    expect(mocks.apiFetch.mock.calls[0][1].json.module_ids).toEqual(["m-1"]);
    expect(temp?.module_ids).toEqual(["m-1"]);
    // Without a module: no module_ids key at all.
    mocks.apiFetch.mockReset();
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "x", "x"));
    await create("Tanpa modul", "s-todo");
    expect("module_ids" in mocks.apiFetch.mock.calls[0][1].json).toBe(false);
  });

  test("an API error removes the temp card, returns the message and leaves nothing pending", async () => {
    const sync = setup();
    mount(sync);
    let seen = 0;
    mocks.apiFetch.mockImplementation(async () => {
      seen = ids(sync).filter((id) => id.startsWith("tmp-")).length; // visible while the request is in flight
      throw new ApiError(422, "invalid_title", "Judul tidak valid");
    });
    expect(await create("Judul", "s-todo")).toBe("Judul tidak valid");
    expect(seen).toBe(1);
    expect(sync.getState().items.size).toBe(0);
    expect(sync.pendingCount).toBe(0);
  });

  test("a 500 behaves the same", async () => {
    const sync = setup([item("i1")]);
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(500, "internal", "Terjadi kesalahan"));
    expect(await create("Judul", "s-todo")).toBe("Terjadi kesalahan");
    expect(ids(sync)).toEqual(["i1"]);
    expect(sync.pendingCount).toBe(0);
  });

  test("a network error rolls back with the connection message", async () => {
    const sync = setup();
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "network", "Tidak dapat terhubung ke server"));
    expect(await create("Judul", "s-todo")).toBe("Tidak dapat terhubung ke server");
    expect(sync.getState().items.size).toBe(0);
    expect(sync.pendingCount).toBe(0);
  });

  test("a non-API failure still rolls back with a generic message", async () => {
    const sync = setup();
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new Error("boom"));
    expect(await create("Judul", "s-todo")).toBe("Gagal menambah task");
    expect(sync.pendingCount).toBe(0);
  });

  test("success swaps the temp card for the DTO, echo after the response", async () => {
    const sync = setup();
    mount(sync);
    let cmid = "";
    const dto = item("real", { title: "Judul", number: 7, key: "BIL-7", sort_key: "a0" });
    mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
      cmid = init.mutationId;
      return dto;
    });
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(ids(sync)).toEqual(["real"]);
    expect(sync.pendingCount).toBe(0);
    const echo: SyncEvent = { seq: 11, type: "item.created", entity_id: "real", version: 1, client_mutation_id: cmid, actor_user_id: "u-me", payload: dto };
    sync.onEvent(echo);
    expect(ids(sync)).toEqual(["real"]);
  });

  test("success swaps the temp card for the DTO, echo before the response", async () => {
    const sync = setup();
    mount(sync);
    const dto = item("real", { title: "Judul", number: 7, key: "BIL-7" });
    mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
      sync.onEvent({ seq: 11, type: "item.created", entity_id: "real", version: 1, client_mutation_id: init.mutationId, actor_user_id: "u-me", payload: dto });
      return dto;
    });
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(ids(sync)).toEqual(["real"]);
    expect(sync.pendingCount).toBe(0);
  });

  test("sends the parsed fields and a sort_key after the column's last card", async () => {
    const sync = setup([item("i1", { sort_key: "a5" })]);
    mount(sync);
    mocks.apiFetch.mockResolvedValue(item("real", { sort_key: "a6" }));
    await create("Cek !bug @rd #tinggi", "s-todo");
    const [path, init] = mocks.apiFetch.mock.calls[0];
    expect(path).toBe("/api/projects/p1/items");
    expect(init.json).toMatchObject({ title: "Cek", type: "bug", priority: "high", assignee_ids: ["u-rd"], status_id: "s-todo", sort_key: "a6" });
  });

  test("a malformed neighbour sort_key sends no sort_key instead of throwing", async () => {
    const sync = setup([item("i1", { sort_key: "!!bad" })]);
    mount(sync);
    mocks.apiFetch.mockResolvedValue(item("real"));
    await expect(create("Judul", "s-todo")).resolves.toBeNull();
    expect(mocks.apiFetch.mock.calls[0][1].json.sort_key).toBeUndefined();
  });

  test("a retry after a lost response reuses the mutation id and shows one card", async () => {
    const sync = setup();
    mount(sync);
    const dto = item("real", { title: "Judul", number: 7, key: "BIL-7" });
    const seen: string[] = [];
    mocks.apiFetch
      .mockImplementationOnce(async (_p: string, init: { mutationId: string }) => {
        seen.push(init.mutationId);
        throw new ApiError(0, "timeout", "Server tidak merespons"); // the server committed, the answer was lost
      })
      .mockImplementationOnce(async (_p: string, init: { mutationId: string }) => {
        seen.push(init.mutationId);
        return dto; // 200 replay with the current DTO
      });
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(ids(sync)).toEqual(["real"]);
    expect(sync.pendingCount).toBe(0);
  });

  test("onCreated receives the confirmed DTO once", async () => {
    const sync = setup();
    const created: Item[] = [];
    mount(sync, (it) => created.push(it));
    const dto = item("real", { title: "Judul", number: 7, key: "BIL-7" });
    mocks.apiFetch
      .mockImplementationOnce(async () => {
        expect(created).toHaveLength(0); // not for the temporary card
        throw new ApiError(0, "timeout", "Server tidak merespons");
      })
      .mockImplementationOnce(async () => dto); // the retry's 200 replay
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(created).toEqual([dto]);

    // A failure calls nothing.
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "invalid_title", "Judul tidak valid"));
    expect(await create("Lain", "s-todo")).toBe("Judul tidak valid");
    expect(created).toHaveLength(1);
  });

  test("a throwing onCreated does not turn a created task into a failure", async () => {
    const sync = setup();
    mount(sync, () => {
      throw new Error("boom");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.apiFetch.mockResolvedValueOnce(item("real", { title: "Judul", key: "BIL-7" }));
    await expect(create("Judul", "s-todo")).resolves.toBeNull();
    expect(ids(sync)).toEqual(["real"]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  test("a definitive API error is not retried", async () => {
    const sync = setup();
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "invalid_title", "Judul tidak valid"));
    await create("Judul", "s-todo");
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
  });

  test("resubmitting the same text after two failures reuses the mutation id", async () => {
    const sync = setup();
    mount(sync);
    const seen: string[] = [];
    mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
      seen.push(init.mutationId);
      if (seen.length <= 2) throw new ApiError(0, "network", "Tidak dapat terhubung ke server");
      return item("real", { title: "Judul" });
    });
    expect(await create("Judul", "s-todo")).toBe("Tidak dapat terhubung ke server");
    expect(sync.getState().items.size).toBe(0);
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(1);
    expect(ids(sync)).toEqual(["real"]);
    // After success a new submission of the same text is a new task.
    mocks.apiFetch.mockResolvedValue(item("real2", { title: "Judul" }));
    await create("Judul", "s-todo");
    expect(mocks.apiFetch.mock.calls.at(-1)![1].mutationId).not.toBe(seen[0]);
  });

  test("different text or another column gets a new mutation id", async () => {
    const sync = setup();
    mount(sync);
    const seen: string[] = [];
    mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
      seen.push(init.mutationId);
      throw new ApiError(0, "network", "x");
    });
    await create("Judul", "s-todo");
    await create("Judul lain", "s-todo");
    expect(new Set(seen).size).toBe(2);
  });

  test("the mutation id is reused only within two minutes", async () => {
    vi.useFakeTimers();
    try {
      const sync = setup();
      mount(sync);
      const seen: string[] = [];
      mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
        seen.push(init.mutationId);
        throw new ApiError(0, "network", "x");
      });
      await create("Judul", "s-todo"); // 2 attempts
      vi.advanceTimersByTime(119_000);
      await create("Judul", "s-todo");
      expect(seen[2]).toBe(seen[0]);
      vi.advanceTimersByTime(121_000);
      await create("Judul", "s-todo");
      expect(seen[4]).not.toBe(seen[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a 404 on the retry (original deleted) returns the error and the next create uses a new id", async () => {
    const sync = setup();
    mount(sync);
    const seen: string[] = [];
    mocks.apiFetch.mockImplementation(async (_p: string, init: { mutationId: string }) => {
      seen.push(init.mutationId);
      if (seen.length === 1) throw new ApiError(0, "timeout", "Server tidak merespons");
      if (seen.length === 2) throw new ApiError(404, "not_found", "Task tidak ditemukan");
      return item("real");
    });
    expect(await create("Judul", "s-todo")).toBe("Task tidak ditemukan");
    expect(sync.getState().items.size).toBe(0);
    expect(await create("Judul", "s-todo")).toBeNull();
    expect(seen[2]).not.toBe(seen[0]);
  });

  test("a bad requester email or empty title never reaches the network", async () => {
    const sync = setup();
    mount(sync);
    expect(await create("Judul req:x", "s-todo")).toBe("Format email pemohon tidak valid");
    expect(await create("!bug", "s-todo")).toBe("Tulis judul task dulu");
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(sync.pendingCount).toBe(0);
    expect(isTempItem({ id: "tmp-x" })).toBe(true);
  });
});

// --- T31: the Intake page's quick add ("Catat permintaan…")
describe("quick-add create, intake", () => {
  test("intake: true sends no status or sort key; the temporary row and the DTO stay in the intake list, never on the board", async () => {
    const sync = setup([item("a", { sort_key: "a5" })], { protocol: 3, intake: [] });
    function Probe() {
      create = useCreateItem(project, sync, undefined, { intake: true });
      return null;
    }
    act(() => root.render(<Probe />));
    let temp: Item | undefined;
    let resolve!: (v: Item) => void;
    mocks.apiFetch.mockImplementation(() => {
      temp = [...sync.getState().intake.values()].find((i) => i.id.startsWith("tmp-"));
      return new Promise((r) => (resolve = r));
    });
    const done = create("Minta akses req:sari@contoh.id", null);
    expect(temp).toMatchObject({ title: "Minta akses", intake_state: "pending", requester: { email: "sari@contoh.id" } });
    expect(ids(sync)).toEqual(["a"]);
    const body = mocks.apiFetch.mock.calls[0][1].json;
    expect(body).toMatchObject({ intake: true, title: "Minta akses", requesters: [{ name: "", email: "sari@contoh.id" }] });
    expect(body.status_id).toBeUndefined();
    expect(body.sort_key).toBeUndefined();
    await act(async () => {
      resolve(item("r1", { title: "Minta akses", intake_state: "pending", key: "BIL-2" }));
      expect(await done).toBeNull();
    });
    expect([...sync.getState().intake.keys()]).toEqual(["r1"]);
    expect(ids(sync)).toEqual(["a"]);
  });
});
// --- end T31
