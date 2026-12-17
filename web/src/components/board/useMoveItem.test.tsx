import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { compareItems } from "@/lib/board";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project, Snapshot } from "@/lib/types";
import { MOVE_TIMEOUT_MS, RESYNC_MESSAGE, useMoveItem, type DropInterceptor } from "./useMoveItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), celebrate: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));
vi.mock("@/lib/confetti", () => ({ celebrateIfAllowed: mocks.celebrate }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const statuses: Snapshot["statuses"] = [
  { id: "s-todo", name: "To Do", category: "unstarted", position: 1, color: "#000" },
  { id: "s-doing", name: "In Progress", category: "started", position: 2, color: "#000" },
  { id: "s-wait", name: "Menunggu Konfirmasi", category: "awaiting_confirmation", position: 3, color: "#000" },
  { id: "s-done", name: "Done", category: "done", position: 4, color: "#000" },
];

function item(id: string, status: string, sort: string, over: Partial<Item> = {}): Item {
  return {
    id, project_id: "p1", number: 1, key: `BIL-${id}`, type: "task", title: id, has_description: false, description_rev: 0, status_id: status,
    priority: "none", sort_key: sort, due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
    requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", ...over,
  };
}

function setup(items: Item[]) {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses, labels: [], members: [], items, seq: 10 });
  return sync;
}
const column = (s: ProjectSync, status: string) =>
  [...s.getState().items.values()].filter((i) => i.status_id === status).sort(compareItems).map((i) => i.id);

let host: HTMLDivElement;
let root: Root;
let hook: ReturnType<typeof useMoveItem>;
function mount(sync: ProjectSync, interceptor?: DropInterceptor) {
  function Probe() {
    hook = useMoveItem(project, sync, interceptor);
    return null;
  }
  act(() => root.render(<Probe />));
}

beforeEach(() => {
  mocks.apiFetch.mockReset();
  mocks.celebrate.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("useMoveItem", () => {
  test("applies the move optimistically with a key between the neighbours, then confirms with the response", async () => {
    const sync = setup([item("a", "s-todo", "a0"), item("x", "s-doing", "a0"), item("y", "s-doing", "a1")]);
    mount(sync);
    let during: string[] = [];
    mocks.apiFetch.mockImplementation(async (_path: string, init: { json: { sort_key: string } }) => {
      during = column(sync, "s-doing");
      return item("a", "s-doing", init.json.sort_key, { version: 2 });
    });
    await act(() => hook.move("a", "s-doing", 1));

    expect(during).toEqual(["x", "a", "y"]); // visible before the response
    const [path, init] = mocks.apiFetch.mock.calls[0];
    expect(path).toBe("/api/items/a/move");
    expect(init.method).toBe("POST");
    expect(init.mutationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(init.json.status_id).toBe("s-doing");
    expect(init.json.sort_key > "a0" && init.json.sort_key < "a1").toBe(true);
    expect(column(sync, "s-doing")).toEqual(["x", "a", "y"]);
    expect(sync.pendingCount).toBe(0);
    expect(sync.getState().items.get("a")!.version).toBe(2);
  });

  test("move with among: the key falls between the visible neighbours, even with hidden cards between them", async () => {
    // To Do (full): h0 a0, v1 a1, h1 a2, v2 a3, v3 a4. Visible: v1, v2, v3. Drag v3 between v1 and v2.
    const sync = setup([
      item("h0", "s-todo", "a0"), item("v1", "s-todo", "a1"), item("h1", "s-todo", "a2"),
      item("v2", "s-todo", "a3"), item("v3", "s-todo", "a4"),
    ]);
    mount(sync);
    mocks.apiFetch.mockImplementation(async (_p: string, init: { json: { sort_key: string } }) => item("v3", "s-todo", init.json.sort_key, { version: 2 }));
    await act(() => hook.move("v3", "s-todo", 1, ["v1", "v2"]));

    const key = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    expect(key > "a1" && key < "a3").toBe(true);
    expect(key).not.toBe("a2"); // never the hidden card's own key (the midpoint of a1 and a3)
    expect(column(sync, "s-todo").filter((id) => id.startsWith("v"))).toEqual(["v1", "v3", "v2"]);
  });

  test("move with among: neighbours follow the current order when the cards were reordered meanwhile", async () => {
    // The board saw v1, v2 (and passed that order); a remote move put v2 first while a dialog was open.
    const sync = setup([item("v2", "s-todo", "a0"), item("h", "s-todo", "a1"), item("v1", "s-todo", "a2"), item("x", "s-doing", "a0")]);
    mount(sync);
    mocks.apiFetch.mockImplementation(async (_p: string, init: { json: { sort_key: string } }) => item("x", "s-todo", init.json.sort_key, { version: 2 }));
    await act(() => hook.move("x", "s-todo", 1, ["v1", "v2"]));
    const key = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    // Between the first and the second visible card as they stand now (v2 a0, v1 a2), not an inverted pair.
    expect(key > "a0" && key < "a2").toBe(true);
  });

  test("move with among: the ends of the visible list and a drop at the end (null)", async () => {
    const sync = setup([item("h0", "s-todo", "a0"), item("v1", "s-todo", "a1"), item("v2", "s-todo", "a2"), item("h3", "s-todo", "a3"), item("x", "s-doing", "a0")]);
    mount(sync);
    mocks.apiFetch.mockImplementation(async (_p: string, init: { json: { sort_key: string } }) => item("x", "s-todo", init.json.sort_key, { version: 2 }));
    await act(() => hook.move("x", "s-todo", 0, ["v1", "v2"]));
    const first = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    expect(first < "a1").toBe(true);
    expect(first).not.toBe("a0");

    mocks.apiFetch.mockClear();
    await act(() => hook.move("x", "s-todo", null, ["v1", "v2"]));
    const end = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    expect(end > "a2").toBe(true);
    expect(end).not.toBe("a3");
  });

  test("a retried filtered move keeps the visible neighbours (settled retry and bail retry)", async () => {
    // To Do (full): h0 a0, v1 a1, h1 a2, v2 a3. Visible: v1, v2. Drop x between v1 and v2 (index 1 among them).
    const sync = setup([
      item("h0", "s-todo", "a0"), item("v1", "s-todo", "a1"), item("h1", "s-todo", "a2"),
      item("v2", "s-todo", "a3"), item("x", "s-doing", "a0"),
    ]);
    let retry: (() => void) | null = null;
    const interceptor: DropInterceptor = Object.assign(async () => ({}), {
      settled: (_id: string, o: { error: string | null; retry: () => void }) => {
        retry = o.error ? o.retry : null;
      },
    });
    mount(sync, interceptor);
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(500, "internal", "Gagal"));
    await act(() => hook.move("x", "s-todo", 1, ["v1", "v2"]));
    expect(retry).not.toBeNull();

    mocks.apiFetch.mockClear();
    mocks.apiFetch.mockImplementation(async (_p: string, init: { json: { sort_key: string } }) => item("x", "s-todo", init.json.sort_key, { version: 2 }));
    await act(async () => {
      retry!();
      await Promise.resolve();
    });
    await act(async () => {});
    const key = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    // Index 1 among the visible cards = between v1 (a1) and v2 (a3); without `among` it would land after h0 (a0..a1).
    expect(key > "a1" && key < "a3").toBe(true);
    expect(key).not.toBe("a2");

    // The bail path (a resync before the drop) hands back a retry with the same neighbours too.
    const sync2 = setup([
      item("h0", "s-todo", "a0"), item("v1", "s-todo", "a1"), item("h1", "s-todo", "a2"),
      item("v2", "s-todo", "a3"), item("x", "s-doing", "a0"),
    ]);
    mount(sync2, interceptor);
    sync2.beginResync();
    retry = null;
    await act(() => hook.move("x", "s-todo", 1, ["v1", "v2"]));
    expect(retry).not.toBeNull();
    sync2.setSnapshot({ project, statuses, labels: [], members: [], items: [...sync2.getState().items.values()], seq: 11 });
    mocks.apiFetch.mockClear();
    await act(async () => {
      retry!();
      await Promise.resolve();
    });
    await act(async () => {});
    const key2 = mocks.apiFetch.mock.calls[0][1].json.sort_key as string;
    expect(key2 > "a1" && key2 < "a3").toBe(true);
    expect(key2).not.toBe("a2");
  });

  test("the response is the truth: a redirect to awaiting stays in awaiting and does not celebrate", async () => {
    const sync = setup([item("a", "s-doing", "a0")]);
    mount(sync);
    mocks.apiFetch.mockResolvedValue(item("a", "s-wait", "a0", { version: 2 }));
    await act(() => hook.move("a", "s-done", null));
    expect(sync.getState().items.get("a")!.status_id).toBe("s-wait");
    expect(mocks.celebrate).not.toHaveBeenCalled();
  });

  test("celebrates only when the confirmed status is done", async () => {
    const sync = setup([item("a", "s-doing", "a0")]);
    mount(sync);
    mocks.apiFetch.mockResolvedValue(item("a", "s-done", "a0", { version: 2 }));
    await act(() => hook.move("a", "s-done", null));
    expect(mocks.celebrate).toHaveBeenCalledTimes(1);
  });

  test("an API error rolls back and reports the message", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(422, "requester_required", "Task ini perlu email pemohon. Isi email pemohon dulu."));
    await act(() => hook.move("a", "s-wait", null));
    expect(sync.getState().items.get("a")!.status_id).toBe("s-todo");
    expect(sync.pendingCount).toBe(0);
    expect(hook.error).toBe("Task ini perlu email pemohon. Isi email pemohon dulu.");
    act(() => hook.clearError());
    expect(hook.error).toBeNull();
  });

  test("the interceptor runs first: null cancels, extras are sent", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    const seen: string[] = [];
    mount(sync, async (it, to) => {
      seen.push(`${it.id}->${to.id}`);
      return null;
    });
    await act(() => hook.move("a", "s-doing", null));
    expect(seen).toEqual(["a->s-doing"]);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(column(sync, "s-todo")).toEqual(["a"]);

    mount(sync, async () => ({ completion_note: "Selesai", notify_requester: true }));
    mocks.apiFetch.mockResolvedValue(item("a", "s-done", "a0", { version: 2 }));
    await act(() => hook.move("a", "s-done", null));
    expect(mocks.apiFetch.mock.calls[0][1].json).toMatchObject({ status_id: "s-done", completion_note: "Selesai", notify_requester: true });
  });

  test("a malformed neighbour key sends no sort_key and lets the server place the card", async () => {
    const sync = setup([item("a", "s-todo", "a0"), item("x", "s-doing", "!!bad!!")]);
    mount(sync);
    mocks.apiFetch.mockResolvedValue(item("a", "s-doing", "a1", { version: 2 }));
    await act(() => hook.move("a", "s-doing", 1));
    expect(mocks.apiFetch.mock.calls[0][1].json.sort_key).toBeUndefined();
  });

  test("refuses while resyncing and while the same card is already moving", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync);
    let release!: () => void;
    mocks.apiFetch.mockImplementation(
      () => new Promise<Item>((res) => (release = () => res(item("a", "s-doing", "a0", { version: 2 })))),
    );
    let first!: Promise<void>;
    act(() => {
      first = hook.move("a", "s-doing", null);
    });
    expect(hook.pending.has("a")).toBe(true);
    await act(() => hook.move("a", "s-done", null)); // second drop on a pending card
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await first;
    });
    expect(hook.pending.has("a")).toBe(false);

    mocks.apiFetch.mockClear();
    sync.beginResync();
    expect(sync.getState().resyncing).toBe(true);
    await act(() => hook.move("a", "s-todo", null));
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  test("a response that never comes times out, rolls back and frees the card", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync);
    mocks.apiFetch.mockRejectedValue(new ApiError(0, "timeout", "Server tidak merespons"));
    await act(() => hook.move("a", "s-doing", null));
    expect(mocks.apiFetch.mock.calls[0][1].timeoutMs).toBe(MOVE_TIMEOUT_MS);
    expect(sync.getState().items.get("a")!.status_id).toBe("s-todo");
    expect(sync.pendingCount).toBe(0);
    expect(hook.error).toBe("Gagal memindahkan task");
    expect(hook.pending.has("a")).toBe(false);
  });

  test("a rejecting interceptor sets the error and frees the card", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync, async () => {
      throw new Error("dialog crashed");
    });
    await act(() => hook.move("a", "s-doing", null));
    expect(hook.error).toBe("Gagal memindahkan task");
    expect(hook.pending.has("a")).toBe(false);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    mount(sync, async () => {
      throw new ApiError(422, "x", "Alasan wajib diisi");
    });
    await act(() => hook.move("a", "s-doing", null));
    expect(hook.error).toBe("Alasan wajib diisi");
  });

  test("a resync that starts while the interceptor is open discards the drop with a message", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync, async () => {
      sync.beginResync();
      return {};
    });
    await act(() => hook.move("a", "s-doing", null));
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(hook.error).toBe(RESYNC_MESSAGE);
    expect(hook.pending.has("a")).toBe(false);
  });

  test("optimistic move stamps updated_at (a card dropped into a long Done column sorts by it and must not vanish)", async () => {
    const sync = setup([item("a", "s-todo", "a0")]);
    mount(sync);
    let during = "";
    mocks.apiFetch.mockImplementation(async () => {
      during = sync.getState().items.get("a")!.updated_at;
      return item("a", "s-done", "a0", { version: 2 });
    });
    const before = Date.now();
    await act(() => hook.move("a", "s-done", null));
    expect(during).not.toBe("2026-12-10T00:00:00Z");
    expect(Date.parse(during)).toBeGreaterThanOrEqual(before);
  });
});
