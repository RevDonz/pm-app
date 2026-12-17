import { beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { ProjectSync } from "@/lib/sync/ProjectSync";
import type { Item, Project } from "@/lib/types";
import { DELETE_FAILED, deleteItem } from "./deleteItem";

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<typeof import("@/lib/api")>()), apiFetch: mocks.apiFetch }));

const project: Project = { id: "p1", key: "BIL", name: "Billing", emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" };
const item = (id: string): Item => ({
  id, project_id: "p1", number: 1, key: `BIL-${id}`, type: "task", title: id, has_description: false, description_rev: 0, status_id: "s1",
  priority: "none", sort_key: "a0", due_date: null, assignee_ids: [], label_ids: [], created_by: "u-me",
  requester: null, requesters: [], bug: null, version: 1, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z",
});
function setup() {
  const sync = new ProjectSync("p1", "u-me");
  sync.setSnapshot({ project, statuses: [], labels: [], members: [], items: [item("i1"), item("i2")], seq: 10 });
  return sync;
}

beforeEach(() => {
  mocks.apiFetch.mockReset(); // block body: a function returned from beforeEach would run as a teardown
});

describe("deleteItem", () => {
  test("hides the card at once and sends DELETE with a mutation id", async () => {
    const sync = setup();
    let resolve!: () => void;
    mocks.apiFetch.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const p = deleteItem(sync, "i1");
    expect(sync.getState().items.has("i1")).toBe(false);
    expect(sync.getState().items.has("i2")).toBe(true);
    const [url, init] = mocks.apiFetch.mock.calls[0];
    expect(url).toBe("/api/items/i1");
    expect(init).toMatchObject({ method: "DELETE" });
    expect(typeof init.mutationId).toBe("string");
    resolve();
    expect(await p).toEqual({ ok: true });
    expect(sync.getState().items.has("i1")).toBe(false);
  });

  test("a failure brings the card back and returns the server's message", async () => {
    const sync = setup();
    mocks.apiFetch.mockImplementation(async () => {
      throw new ApiError(404, "item_not_found", "Task tidak ditemukan");
    });
    expect(await deleteItem(sync, "i1")).toEqual({ ok: false, message: "Task tidak ditemukan" });
    expect(sync.getState().items.has("i1")).toBe(true);
    expect(sync.pendingCount).toBe(0);
  });

  test("a timeout rolls back with a generic message", async () => {
    const sync = setup();
    mocks.apiFetch.mockImplementation(async () => {
      throw new ApiError(0, "timeout", "timeout");
    });
    expect(await deleteItem(sync, "i1")).toEqual({ ok: false, message: DELETE_FAILED });
    expect(sync.getState().items.has("i1")).toBe(true);
  });

  test("refused while the board resyncs", async () => {
    const sync = setup();
    sync.beginResync();
    const r = await deleteItem(sync, "i1");
    expect(r.ok).toBe(false);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });
});
