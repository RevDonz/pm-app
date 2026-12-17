import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { lookupQueryKey } from "@/lib/search";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project } from "@/lib/types";
import { FAILED_MESSAGE, PATCH_TIMEOUT_MS, RESYNC_MESSAGE, useItemPatch, useItemPatcher, type PatchOutcome } from "./useItemPatch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const base: Item = {
  id: "i1", project_id: "p1", number: 1, key: "BIL-1", type: "task", title: "Lama", has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
};

function setup() {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [base], seq: 1 });
  return sync;
}
const title = (s: ProjectSync) => s.getState().items.get("i1")!.title;

let host: HTMLDivElement;
let root: Root;
let hook: ReturnType<typeof useItemPatch>;
function mount(sync: ProjectSync) {
  function Probe() {
    hook = useItemPatch(sync, "i1");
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

describe("useItemPatch", () => {
  test("shows the change at once, sends it with one mutation id and a timeout, and confirms with the response", async () => {
    const sync = setup();
    mount(sync);
    let finish!: (it: Item) => void;
    mocks.apiFetch.mockReturnValue(new Promise<Item>((r) => (finish = r)));

    let done!: Promise<boolean>;
    act(() => {
      done = hook.save("title", { title: "Baru" }, { title: "Baru" });
    });
    expect(title(sync)).toBe("Baru");
    expect(sync.pendingCount).toBe(1);
    const [path, init] = mocks.apiFetch.mock.calls[0];
    expect(path).toBe("/api/items/i1");
    expect(init).toMatchObject({ method: "PATCH", json: { title: "Baru" }, timeoutMs: PATCH_TIMEOUT_MS });
    expect(init.mutationId).toMatch(/\S/);

    await act(async () => {
      finish({ ...base, title: "Baru", version: 2 });
      expect(await done).toBe(true);
    });
    expect(sync.pendingCount).toBe(0);
    expect(sync.getState().items.get("i1")).toMatchObject({ title: "Baru", version: 2 });
  });

  test("rolls back and shows the server message on an error", async () => {
    const sync = setup();
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "invalid_assignee", "Penerima tugas tidak valid"));
    await act(async () => {
      expect(await hook.save("assignees", { assignee_ids: ["x"] }, { assignee_ids: ["x"] })).toBe(false);
    });
    expect(sync.getState().items.get("i1")!.assignee_ids).toEqual([]);
    expect(hook.errors.assignees).toBe("Penerima tugas tidak valid");
    act(() => hook.clearError("assignees"));
    expect(hook.errors.assignees).toBeUndefined();
  });

  test("a timeout is a generic failure and also rolls back", async () => {
    const sync = setup();
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    await act(async () => {
      await hook.save("title", { title: "Baru" }, { title: "Baru" });
    });
    expect(title(sync)).toBe("Lama");
    expect(hook.errors.title).toBe(FAILED_MESSAGE);
  });

  test("refuses to send while the board is resyncing", async () => {
    const sync = setup();
    sync.beginResync();
    mount(sync);
    await act(async () => {
      expect(await hook.save("title", { title: "Baru" }, { title: "Baru" })).toBe(false);
    });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(hook.errors.title).toBe(RESYNC_MESSAGE);
    expect(title(sync)).toBe("Lama");
  });
});

// --- Fase 2 fix wave M10: a declined request lives only in the lookup cache.
describe("useItemPatch on a task the store does not hold (a declined request, lookup only)", () => {
  const declined: Item = { ...base, id: "i9", key: "BIL-9", title: "Ditolak", intake_state: "declined", priority: "none" };
  function mountLookup() {
    const sync = setup();
    const qc = new QueryClient();
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: declined, project: { id: "p1", key: "BIL", name: "Billing", emoji: "💳" } });
    function Probe() {
      hook = useItemPatch(sync, "i9");
      return null;
    }
    act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
    const shown = () => (qc.getQueryData(lookupQueryKey("BIL-9")) as { item: Item }).item;
    return { sync, qc, shown };
  }

  test("the lookup copy shows the change at once and takes the server's answer", async () => {
    const { shown } = mountLookup();
    let finish!: (it: Item) => void;
    mocks.apiFetch.mockReturnValue(new Promise<Item>((r) => (finish = r)));
    let done!: Promise<boolean>;
    act(() => {
      done = hook.save("priority", { priority: "high" }, { priority: "high" });
    });
    expect(shown().priority).toBe("high");
    await act(async () => {
      finish({ ...declined, priority: "high", version: 2 });
      expect(await done).toBe(true);
    });
    expect(shown()).toMatchObject({ priority: "high", version: 2, title: "Ditolak" });
  });

  test("a failed save puts the lookup copy's field back", async () => {
    const { shown } = mountLookup();
    mocks.apiFetch.mockRejectedValue(new ApiError(409, "item_archived", "Task ini diarsipkan."));
    await act(async () => {
      expect(await hook.save("priority", { priority: "urgent" }, { priority: "urgent" })).toBe(false);
    });
    expect(shown().priority).toBe("none");
    expect(hook.errors.priority).toBe("Task ini diarsipkan.");
  });
});

// --- Fix wave round 2: the lookup copy of an off-store task.
describe("useItemPatch lookup copy: races and the server's answer", () => {
  const declined: Item = { ...base, id: "i9", key: "BIL-9", title: "Ditolak", intake_state: "declined", priority: "none", start_date: "2026-12-20" };
  const ref = { id: "p1", key: "BIL", name: "Billing", emoji: "💳" };
  function mountLookup() {
    const sync = setup();
    const qc = new QueryClient();
    qc.setQueryData(lookupQueryKey("BIL-9"), { item: declined, project: ref });
    function Probe() {
      hook = useItemPatch(sync, "i9");
      return null;
    }
    act(() => root.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
    const shown = () => (qc.getQueryData(lookupQueryKey("BIL-9")) as { item: Item }).item;
    return { qc, shown };
  }

  test("the answer replaces the copy: a field the server cleared (absent key, F3) is gone", async () => {
    const { shown } = mountLookup();
    const answer: Item = { ...declined, priority: "high", version: 2 };
    delete (answer as Partial<Item>).start_date;
    mocks.apiFetch.mockResolvedValue(answer);
    await act(async () => {
      expect(await hook.save("priority", { priority: "high" }, { priority: "high" })).toBe(true);
    });
    expect(shown().priority).toBe("high");
    expect("start_date" in shown()).toBe(false);
  });

  test("an older save that fails does not undo a newer one that succeeded", async () => {
    const { shown } = mountLookup();
    let failFirst!: (e: unknown) => void;
    let okSecond!: (it: Item) => void;
    mocks.apiFetch
      .mockReturnValueOnce(new Promise((_, rej) => (failFirst = rej)))
      .mockReturnValueOnce(new Promise((res) => (okSecond = res)));
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    await act(async () => {
      first = hook.save("priority", { priority: "high" }, { priority: "high" });
      await Promise.resolve();
      second = hook.save("priority", { priority: "urgent" }, { priority: "urgent" });
      await Promise.resolve();
    });
    expect(shown().priority).toBe("urgent");
    await act(async () => {
      okSecond({ ...declined, priority: "urgent", version: 3 });
      expect(await second).toBe(true);
    });
    await act(async () => {
      failFirst(new ApiError(500, "internal", "Terjadi kesalahan pada server"));
      expect(await first).toBe(false);
    });
    expect(shown().priority).toBe("urgent");
  });

  test("a lookup refetch in flight is cancelled before the optimistic write, so it cannot bring the old value back", async () => {
    const { qc, shown } = mountLookup();
    let answerOld!: (v: unknown) => void;
    // The panel's lookup asks again (an echo made it stale) and its answer, from before the save, is slow.
    void qc.fetchQuery({ queryKey: lookupQueryKey("BIL-9"), queryFn: () => new Promise((r) => (answerOld = r)), staleTime: 0 }).catch(() => {});
    mocks.apiFetch.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      void hook.save("priority", { priority: "high" }, { priority: "high" });
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    await act(async () => {
      answerOld({ item: declined, project: ref });
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(shown().priority).toBe("high");
  });

  test("requests leave in the order of the saves, even while a lookup refetch is being cancelled (round 3)", async () => {
    const { qc, shown } = mountLookup();
    void qc.fetchQuery({ queryKey: lookupQueryKey("BIL-9"), queryFn: () => new Promise(() => {}), staleTime: 0 }).catch(() => {});
    mocks.apiFetch.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      void hook.save("priority", { priority: "high" }, { priority: "high" });
      void hook.save("priority", { priority: "urgent" }, { priority: "urgent" });
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(mocks.apiFetch.mock.calls.map((c) => (c[1] as { json: { priority: string } }).json.priority)).toEqual(["high", "urgent"]);
    expect(shown().priority).toBe("urgent");
  });
});

test("useItemPatch keeps its existing behaviour", async () => {
  // save() still resolves a boolean and keeps the field's error; the cases above stay as they were.
  const sync = setup();
  mount(sync);
  mocks.apiFetch.mockResolvedValueOnce({ ...base, title: "Baru", version: 2 });
  await act(async () => {
    expect(await hook.save("title", { title: "Baru" }, { title: "Baru" })).toBe(true);
  });
  expect(hook.errors).toEqual({});
  mocks.apiFetch.mockRejectedValueOnce(new ApiError(422, "invalid_title", "Judul wajib diisi"));
  await act(async () => {
    expect(await hook.save("title", { title: "" }, { title: "" })).toBe(false);
  });
  expect(hook.errors.title).toBe("Judul wajib diisi");
  expect(title(sync)).toBe("Baru");
});

describe("useItemPatcher", () => {
  let patcher: ReturnType<typeof useItemPatcher>;
  function mountPatcher(sync: ProjectSync) {
    function Probe() {
      patcher = useItemPatcher(sync);
      return null;
    }
    act(() => root.render(<Probe />));
  }

  test("useItemPatcher: optimistic, same cmid on the PATCH, confirm on 200", async () => {
    const sync = setup();
    mountPatcher(sync);
    let finish!: (it: Item) => void;
    mocks.apiFetch.mockReturnValue(new Promise<Item>((r) => (finish = r)));
    const applied = vi.spyOn(sync, "applyOptimistic");
    const confirmed = vi.spyOn(sync, "confirm");

    let done!: Promise<PatchOutcome>;
    act(() => {
      done = patcher("i1", { field: "due_date", body: { due_date: "2026-12-22" }, optimistic: { due_date: "2026-12-22" } });
    });
    expect(sync.getState().items.get("i1")!.due_date).toBe("2026-12-22");
    const [path, init] = mocks.apiFetch.mock.calls[0];
    expect(path).toBe("/api/items/i1");
    expect(init).toMatchObject({ method: "PATCH", json: { due_date: "2026-12-22" }, timeoutMs: PATCH_TIMEOUT_MS });
    const cmid = applied.mock.calls[0][0];
    expect(init.mutationId).toBe(cmid);

    await act(async () => {
      finish({ ...base, due_date: "2026-12-22", version: 2 });
      expect(await done).toEqual({ ok: true });
    });
    expect(confirmed).toHaveBeenCalledWith(cmid, expect.objectContaining({ item: expect.objectContaining({ version: 2 }) }));
    expect(sync.pendingCount).toBe(0);
    expect(sync.getState().items.get("i1")).toMatchObject({ due_date: "2026-12-22", version: 2 });
  });

  test("useItemPatcher: 422 rolls back and resolves {ok:false, message from the api}", async () => {
    const sync = setup();
    mountPatcher(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "invalid_date", "Tanggal harus berformat YYYY-MM-DD."));
    let out!: PatchOutcome;
    await act(async () => {
      out = await patcher("i1", { field: "due_date", body: { due_date: "x" }, optimistic: { due_date: "x" } });
    });
    expect(out).toEqual({ ok: false, message: "Tanggal harus berformat YYYY-MM-DD.", code: "invalid_date" });
    expect(sync.getState().items.get("i1")!.due_date).toBeNull();
    expect(sync.pendingCount).toBe(0);
  });

  test("useItemPatcher: a timeout and a resync answer the generic and the resync message", async () => {
    const sync = setup();
    mountPatcher(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    let out!: PatchOutcome;
    await act(async () => {
      out = await patcher("i1", { field: "title", body: { title: "Baru" }, optimistic: { title: "Baru" } });
    });
    expect(out).toEqual({ ok: false, message: FAILED_MESSAGE, code: "timeout" });
    expect(title(sync)).toBe("Lama");

    mocks.apiFetch.mockClear();
    sync.beginResync();
    await act(async () => {
      out = await patcher("i1", { field: "title", body: { title: "Baru" }, optimistic: { title: "Baru" } });
    });
    expect(out).toEqual({ ok: false, message: RESYNC_MESSAGE, code: "resyncing" });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("useItemPatcher: a task still being created (temp id) is refused: nothing optimistic, no request", async () => {
    const sync = setup();
    mountPatcher(sync);
    const applied = vi.spyOn(sync, "applyOptimistic");
    let out!: PatchOutcome;
    await act(async () => {
      out = await patcher("tmp-1", { field: "title", body: { title: "Baru" }, optimistic: { title: "Baru" } });
    });
    expect(out).toEqual({ ok: false, message: FAILED_MESSAGE, code: "temp_item" });
    expect(applied).not.toHaveBeenCalled();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });
});
