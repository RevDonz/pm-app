import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { Notification, Snapshot } from "@/lib/types";
import { notificationStore } from "./notifications";
import {
  _resetSocketForTests,
  configureSocket,
  getPresence,
  getSocketStatus,
  openProject,
  retainProject,
  setPresence,
  startSocket,
  type WebSocketLike,
} from "./socket";

const P = "p1";
const ME = "u-me";

class FakeWS implements WebSocketLike {
  static all: FakeWS[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closedByClient = false;
  onopen: WebSocketLike["onopen"] = null;
  onmessage: WebSocketLike["onmessage"] = null;
  onclose: WebSocketLike["onclose"] = null;
  onerror: WebSocketLike["onerror"] = null;
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closedByClient = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  ofType(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
}

const last = () => FakeWS.all[FakeWS.all.length - 1];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshot(seq: number, name = "Billing"): Snapshot {
  return {
    project: { id: P, key: "BIL", name, emoji: "💳", is_private: false, created_at: "2026-12-10T00:00:00Z" },
    statuses: [],
    labels: [],
    members: [],
    items: [],
    seq,
  };
}

let fetchSnapshot: ReturnType<typeof vi.fn<(id: string) => Promise<Snapshot>>>;
let fetchUnreadCount: ReturnType<typeof vi.fn<() => Promise<number>>>;
let isAuthenticated: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
let redirect: ReturnType<typeof vi.fn<(url: string) => void>>;
let snapSeq: number;

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.all = [];
  snapSeq = 3;
  fetchSnapshot = vi.fn(async () => snapshot(snapSeq));
  fetchUnreadCount = vi.fn(async () => 2);
  isAuthenticated = vi.fn(async () => true);
  redirect = vi.fn();
  configureSocket({
    createWebSocket: (url) => new FakeWS(url),
    fetchSnapshot,
    fetchUnreadCount,
    isAuthenticated,
    redirect,
    random: () => 1, // jitter factor 1: delays are exactly 0.5s × 2^n
    url: () => "ws://test/ws",
  });
});

afterEach(() => {
  _resetSocketForTests();
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

/** Starts the socket, opens it and loads project P to seq `snapSeq`. */
async function readyProject(qc?: QueryClient) {
  startSocket({ queryClient: qc });
  const ws = last();
  ws.open();
  const sync = openProject(P, ME);
  retainProject(P);
  expect(ws.ofType("subscribe")).toEqual([{ type: "subscribe", project_id: P, since: null }]);
  ws.recv({ type: "subscribed", project_id: P, seq: snapSeq });
  await flush();
  expect(sync.status).toBe("ready");
  return { ws, sync };
}

describe("socket", () => {
  test("connects to the given url and reports status", async () => {
    expect(getSocketStatus()).toBe("connecting");
    startSocket();
    expect(last().url).toBe("ws://test/ws");
    last().open();
    expect(getSocketStatus()).toBe("connected");
    last().serverClose(1001);
    expect(getSocketStatus()).toBe("reconnecting");
  });

  test("subscribes with since:null, fetches the snapshot only after subscribed, then applies events", async () => {
    startSocket();
    const ws = last();
    ws.open();
    const sync = openProject(P, ME);
    retainProject(P);
    expect(fetchSnapshot).not.toHaveBeenCalled();
    ws.recv({ type: "subscribed", project_id: P, seq: 3 });
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledWith(P);
    expect(sync.lastSeq).toBe(3);
    ws.recv({ type: "event", project_id: P, event: { seq: 4, type: "label.created", entity_id: "l1", version: null, client_mutation_id: null, actor_user_id: "x", payload: { id: "l1", project_id: P, name: "a", color: "#000" } } });
    expect(sync.lastSeq).toBe(4);
  });

  test("resync_required triggers snapshot reload", async () => {
    const { ws, sync } = await readyProject();
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    ws.recv({ type: "resync_required", project_id: P });
    expect(ws.ofType("subscribe").at(-1)).toEqual({ type: "subscribe", project_id: P, since: null });
    snapSeq = 50;
    ws.recv({ type: "subscribed", project_id: P, seq: 50 });
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(sync.lastSeq).toBe(50);
    expect(sync.needsReload).toBe(false);
  });

  test("a client-side gap triggers resubscribe and reload", async () => {
    const { ws, sync } = await readyProject();
    ws.recv({ type: "event", project_id: P, event: { seq: 9, type: "project.resync", entity_id: null, version: null, client_mutation_id: null, actor_user_id: null, payload: {} } });
    expect(ws.ofType("subscribe").at(-1)).toMatchObject({ since: null });
    snapSeq = 9;
    ws.recv({ type: "subscribed", project_id: P, seq: 9 });
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(sync.lastSeq).toBe(9);
  });

  test("forbidden ends subscription and sets status", async () => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    const { ws, sync } = await readyProject(qc);
    ws.recv({ type: "error", code: "forbidden", project_id: P });
    expect(sync.status).toBe("forbidden");
    expect(inval).toHaveBeenCalledWith({ queryKey: ["projects"] });
    // Never retried, not even after a reconnect.
    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    last().open();
    expect(last()).not.toBe(ws);
    expect(last().ofType("subscribe")).toEqual([]);
  });

  test("internal error triggers resubscribe+reload", async () => {
    const { ws, sync } = await readyProject();
    const before = ws.ofType("subscribe").length;
    ws.recv({ type: "error", code: "internal", project_id: P });
    await vi.advanceTimersByTimeAsync(499);
    expect(ws.ofType("subscribe")).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.ofType("subscribe").at(-1)).toEqual({ type: "subscribe", project_id: P, since: null });
    snapSeq = 7;
    ws.recv({ type: "subscribed", project_id: P, seq: 7 });
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(sync.lastSeq).toBe(7);
  });

  test("too_many_subscriptions, bad_request and not_subscribed change nothing", async () => {
    const { ws, sync } = await readyProject();
    await vi.advanceTimersByTimeAsync(300); // initial project presence
    const n = ws.sent.length;
    for (const code of ["bad_request", "not_subscribed", "too_many_subscriptions"]) {
      ws.recv({ type: "error", code, project_id: P });
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sync.status).toBe("ready");
    expect(ws.sent).toHaveLength(n);
  });

  test("session_revoked redirects", async () => {
    const { ws } = await readyProject();
    ws.recv({ type: "session_revoked" });
    expect(redirect).toHaveBeenCalledWith("/login");
    expect(ws.closedByClient).toBe(true);
    ws.serverClose(1008);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.all).toHaveLength(1);
  });

  test("HTTP 401 on upgrade redirects to login", async () => {
    isAuthenticated.mockResolvedValue(false);
    startSocket();
    last().serverClose(1006); // the browser hides the 401: closed without ever opening
    await flush();
    expect(isAuthenticated).toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledWith("/login");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.all).toHaveLength(1);
  });

  test("429/1008 backoff then resubscribe with since=lastSeq", async () => {
    const { ws, sync } = await readyProject();
    ws.recv({ type: "event", project_id: P, event: { seq: 4, type: "project.updated", entity_id: P, version: null, client_mutation_id: null, actor_user_id: "x", payload: snapshot(0).project } });
    expect(sync.lastSeq).toBe(4);
    expect(fetchUnreadCount).toHaveBeenCalledTimes(1);

    ws.serverClose(1008); // inbound rate limit
    expect(getSocketStatus()).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeWS.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.all).toHaveLength(2);

    last().serverClose(1006); // 429 too_many_connections: never opened
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWS.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWS.all).toHaveLength(3);

    last().serverClose(1013); // send-queue overflow
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeWS.all).toHaveLength(4);

    const ws4 = last();
    ws4.open();
    expect(getSocketStatus()).toBe("connected");
    expect(ws4.ofType("subscribe")).toEqual([{ type: "subscribe", project_id: P, since: 4 }]);
    await flush();
    expect(fetchUnreadCount).toHaveBeenCalledTimes(2);
    // Replayed backlog comes before subscribed and continues the stream.
    ws4.recv({ type: "event", project_id: P, event: { seq: 5, type: "project.updated", entity_id: P, version: null, client_mutation_id: null, actor_user_id: "x", payload: snapshot(0).project } });
    ws4.recv({ type: "subscribed", project_id: P, seq: 5 });
    await flush();
    expect(sync.lastSeq).toBe(5);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
  });

  test("backoff is capped at 10s", async () => {
    startSocket();
    for (let i = 0; i < 8; i++) {
      last().serverClose(1006);
      await flush();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(FakeWS.all).toHaveLength(9);
  });

  test("resync_required while a snapshot fetch is in flight: the stale fetch is ignored", async () => {
    const d1 = deferred<Snapshot>();
    const d2 = deferred<Snapshot>();
    fetchSnapshot.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    startSocket();
    const ws = last();
    ws.open();
    const sync = openProject(P, ME);
    retainProject(P);
    ws.recv({ type: "subscribed", project_id: P, seq: 3 });
    ws.recv({ type: "resync_required", project_id: P });
    ws.recv({ type: "subscribed", project_id: P, seq: 9 });
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    d1.resolve(snapshot(3, "old")); // resolves first, but belongs to the ended subscription
    await flush();
    expect(sync.ready).toBe(false);
    d2.resolve(snapshot(9, "new"));
    await flush();
    expect(sync.getState().project?.name).toBe("new");
    expect(sync.lastSeq).toBe(9);
  });

  test("error internal while a snapshot fetch is in flight: the stale fetch is ignored", async () => {
    const d1 = deferred<Snapshot>();
    const d2 = deferred<Snapshot>();
    fetchSnapshot.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    startSocket();
    const ws = last();
    ws.open();
    const sync = openProject(P, ME);
    retainProject(P);
    ws.recv({ type: "subscribed", project_id: P, seq: 3 });
    ws.recv({ type: "error", code: "internal", project_id: P });
    d1.resolve(snapshot(3, "old"));
    await vi.advanceTimersByTimeAsync(500);
    expect(sync.ready).toBe(false);
    ws.recv({ type: "subscribed", project_id: P, seq: 9 });
    d2.resolve(snapshot(9, "new"));
    await flush();
    expect(sync.getState().project?.name).toBe("new");
    expect(sync.lastSeq).toBe(9);
  });

  test("reconnect while a snapshot fetch is in flight: the stale fetch never overwrites newer state", async () => {
    const d1 = deferred<Snapshot>();
    const d2 = deferred<Snapshot>();
    fetchSnapshot.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    startSocket();
    const ws = last();
    ws.open();
    const sync = openProject(P, ME);
    retainProject(P);
    ws.recv({ type: "subscribed", project_id: P, seq: 3 });
    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    const ws2 = last();
    ws2.open();
    expect(ws2.ofType("subscribe")).toEqual([{ type: "subscribe", project_id: P, since: null }]);
    ws2.recv({ type: "subscribed", project_id: P, seq: 9 });
    d2.resolve(snapshot(9, "new"));
    await flush();
    expect(sync.getState().project?.name).toBe("new");
    d1.resolve(snapshot(3, "old")); // late answer to the dead connection's subscription
    await flush();
    expect(sync.getState().project?.name).toBe("new");
    expect(sync.lastSeq).toBe(9);
  });

  test("three failed snapshot fetches set status error; retries continue until one succeeds", async () => {
    const fail = () => Promise.reject(new ApiError(500, "internal", "x"));
    fetchSnapshot.mockImplementationOnce(fail).mockImplementationOnce(fail).mockImplementationOnce(fail);
    startSocket();
    const ws = last();
    ws.open();
    const sync = openProject(P, ME);
    retainProject(P);
    const subscribedAgain = async (seq: number) => {
      expect(ws.ofType("subscribe").at(-1)).toMatchObject({ since: null });
      ws.recv({ type: "subscribed", project_id: P, seq });
      await flush();
    };
    await subscribedAgain(1); // failure 1
    expect(sync.status).toBe("loading");
    await vi.advanceTimersByTimeAsync(500);
    await subscribedAgain(1); // failure 2
    expect(sync.status).toBe("loading");
    await vi.advanceTimersByTimeAsync(1000);
    await subscribedAgain(1); // failure 3
    expect(sync.status).toBe("error");
    await vi.advanceTimersByTimeAsync(2000);
    await subscribedAgain(3); // success
    expect(sync.status).toBe("ready");
    expect(sync.getState().resyncing).toBe(false);
  });

  test("stopping the socket (logout) clears notifications for the next user", async () => {
    const stop = startSocket();
    last().open();
    await flush();
    last().recv({ type: "notification", notification: { id: "n1", item_id: "i1", item_key: "BIL-1", item_title: "rahasia", project_key: "BIL", kind: "assigned", actor_label: null, data: null, created_at: "", read_at: null, excerpt: null } });
    expect(notificationStore.getSnapshot().latest).toHaveLength(1);
    stop();
    expect(notificationStore.getSnapshot()).toEqual({ unreadCount: 0, latest: [] });
  });

  test("notification frame increments unread count", async () => {
    const { ws } = await readyProject();
    expect(notificationStore.getSnapshot().unreadCount).toBe(2);
    const n = { id: "n1", item_id: "i1", item_key: "BIL-1", item_title: "t", project_key: "BIL", kind: "assigned", actor_label: "Ani", data: null, created_at: "2026-12-10T00:00:00Z", read_at: null, excerpt: null } satisfies Notification;
    ws.recv({ type: "notification", notification: n });
    expect(notificationStore.getSnapshot().unreadCount).toBe(3);
    expect(notificationStore.getSnapshot().latest[0]).toEqual(n);
  });

  test("projects_changed invalidates projects query", async () => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    const { ws } = await readyProject(qc);
    ws.recv({ type: "projects_changed" });
    expect(inval).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });

  test("presence debounce", async () => {
    const { ws } = await readyProject();
    setPresence(P, "i1");
    await vi.advanceTimersByTimeAsync(100);
    setPresence(P, "i2");
    await vi.advanceTimersByTimeAsync(100);
    setPresence(P, "i3");
    await vi.advanceTimersByTimeAsync(299);
    expect(ws.ofType("presence")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: "i3" }]);
    // Unchanged presence is not resent.
    setPresence(P, "i3");
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.ofType("presence")).toHaveLength(1);
    setPresence(P, null);
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.ofType("presence").at(-1)).toEqual({ type: "presence", project_id: P, item_id: null });

    ws.recv({ type: "presence", project_id: P, users: [{ user_id: "u2", item_id: "i3" }] });
    expect(getPresence(P)).toEqual([{ user_id: "u2", item_id: "i3" }]);
  });

  test("project-level presence (item_id null) goes out after subscribe and after reconnect", async () => {
    const { ws } = await readyProject();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: null }]);
    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    const ws2 = last();
    ws2.open();
    expect(ws2.ofType("presence")).toEqual([]); // never ahead of the subscribe
    await vi.advanceTimersByTimeAsync(300);
    expect(ws2.sent.map((m) => m.type)).toEqual(["subscribe", "presence"]);
    expect(ws2.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: null }]);
  });

  test("a queued presence frame never goes out ahead of a resubscribe", async () => {
    startSocket();
    const ws = last();
    ws.open();
    for (let i = 0; i < 20; i++) {
      openProject(`p${i}`, ME);
      retainProject(`p${i}`);
    }
    // Tokens are exhausted: presences queue up behind the last subscribes.
    await vi.advanceTimersByTimeAsync(300);
    ws.recv({ type: "resync_required", project_id: "p0" });
    await vi.advanceTimersByTimeAsync(30_000);
    const p0 = ws.sent.filter((m) => m.project_id === "p0").map((m) => m.type);
    expect(p0).toEqual(["subscribe", "subscribe", "presence"]);
  });

  test("reconnect re-sends the open item presence", async () => {
    const { ws } = await readyProject();
    setPresence(P, "i1");
    await vi.advanceTimersByTimeAsync(300);
    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    const ws2 = last();
    ws2.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws2.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: "i1" }]);
  });

  test("outbound frames stay under the server rate limit", async () => {
    startSocket();
    const ws = last();
    ws.open();
    for (let i = 0; i < 20; i++) {
      openProject(`p${i}`, ME);
      retainProject(`p${i}`);
    }
    for (let i = 0; i < 20; i++) setPresence(`p${i}`, "x");
    await vi.advanceTimersByTimeAsync(300);
    // Never more than the burst at once, then at most 5/s.
    expect(ws.sent.length).toBeLessThanOrEqual(20);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.sent.length).toBeLessThanOrEqual(25);
  });

  test("at most 20 subscriptions per connection", async () => {
    startSocket();
    const ws = last();
    ws.open();
    for (let i = 0; i < 21; i++) {
      openProject(`p${i}`, ME);
      retainProject(`p${i}`);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.ofType("subscribe")).toHaveLength(20);
  });
});
