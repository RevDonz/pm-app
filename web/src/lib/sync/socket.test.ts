import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "@/lib/api";
import type { Notification, Snapshot } from "@/lib/types";
import { _resetProtocolForTests, isAppOutdated } from "@/lib/protocol";
import { notificationStore } from "./notifications";
import {
  _resetSocketForTests,
  BACKOFF_MAX_MS,
  configureSocket,
  FAILING_AFTER,
  FAILING_MIN_MS,
  getPresence,
  getSocketStatus,
  HEARTBEAT_MS,
  openProject,
  retainProject,
  retryNow,
  setPagePresence,
  setPresence,
  SILENCE_MS,
  type SocketStatus,
  startSocket,
  subscribeSocketStatus,
  VISIBLE_PROBE_MS,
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
let online: boolean;
let visible: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.all = [];
  snapSeq = 3;
  fetchSnapshot = vi.fn(async () => snapshot(snapSeq));
  fetchUnreadCount = vi.fn(async () => 2);
  isAuthenticated = vi.fn(async () => true);
  redirect = vi.fn();
  online = true;
  visible = true;
  configureSocket({
    createWebSocket: (url) => new FakeWS(url),
    fetchSnapshot,
    fetchUnreadCount,
    isAuthenticated,
    redirect,
    random: () => 1, // jitter factor 1: delays are exactly 0.5s × 2^n
    url: () => "ws://test/ws",
    isOnline: () => online,
    isVisible: () => visible,
  });
});

afterEach(() => {
  _resetSocketForTests();
  _resetProtocolForTests();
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
    expect(getSocketStatus()).toBe("open");
    last().serverClose(1001);
    await flush(); // after the auth probe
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
    await flush(); // after the auth probe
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
    expect(getSocketStatus()).toBe("open");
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

  test("views_changed invalidates the owner's personal views; a reconnect invalidates them too", async () => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    const { ws } = await readyProject(qc);
    // The first open is not a reconnect.
    expect(inval).not.toHaveBeenCalledWith({ queryKey: ["views"] });
    ws.recv({ type: "views_changed", project_id: P });
    expect(inval).toHaveBeenCalledWith({ queryKey: ["views", P] });
    // A frame for a project this tab does not have open is still the user's: invalidate it too (cheap, no fetch without observers).
    ws.recv({ type: "views_changed", project_id: "p-other" });
    expect(inval).toHaveBeenCalledWith({ queryKey: ["views", "p-other"] });
    inval.mockClear();

    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    expect(last()).not.toBe(ws);
    last().open();
    expect(inval).toHaveBeenCalledWith({ queryKey: ["views"] });
    expect(inval.mock.calls.filter(([a]) => JSON.stringify(a) === JSON.stringify({ queryKey: ["views"] }))).toHaveLength(1);
  });

  test("a views_changed frame without a project id is ignored", async () => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    const { ws } = await readyProject(qc);
    ws.recv({ type: "views_changed" });
    expect(inval).not.toHaveBeenCalled();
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

  test("setPagePresence sends one debounced presence message with page_id", async () => {
    const { ws } = await readyProject();
    setPagePresence(P, "pg1");
    await vi.advanceTimersByTimeAsync(100);
    setPagePresence(P, "pg2");
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: null, page_id: "pg2" }]);
    // Unchanged: not resent. With an open task both keys travel together.
    setPagePresence(P, "pg2");
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.ofType("presence")).toHaveLength(1);
    setPresence(P, "i1");
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.ofType("presence").at(-1)).toEqual({ type: "presence", project_id: P, item_id: "i1", page_id: "pg2" });
    // Leaving the page for another one at once (unmount, then mount) sends only the result.
    setPagePresence(P, null);
    setPagePresence(P, "pg3");
    await vi.advanceTimersByTimeAsync(300);
    expect(ws.ofType("presence")).toHaveLength(3);
    // Without a page the frame is the one a Fase 2 api knows.
    setPresence(P, null);
    setPagePresence(P, null);
    await vi.advanceTimersByTimeAsync(300);
    expect(Object.keys(ws.ofType("presence").at(-1)!)).toEqual(["type", "project_id", "item_id"]);

    ws.recv({ type: "presence", project_id: P, users: [{ user_id: "u2", item_id: null, page_id: "pg1" }] });
    expect(getPresence(P)).toEqual([{ user_id: "u2", item_id: null, page_id: "pg1" }]);
  });

  test("reconnect re-sends the open page", async () => {
    const { ws } = await readyProject();
    setPagePresence(P, "pg1");
    await vi.advanceTimersByTimeAsync(300);
    ws.serverClose(1001);
    await vi.advanceTimersByTimeAsync(500);
    const ws2 = last();
    ws2.open();
    await vi.advanceTimersByTimeAsync(300);
    expect(ws2.ofType("presence")).toEqual([{ type: "presence", project_id: P, item_id: null, page_id: "pg1" }]);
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

describe("socket status and liveness", () => {
  const unsubs: Array<() => void> = [];
  afterEach(() => {
    unsubs.splice(0).forEach((u) => u());
  });

  /** Every status the UI would have seen, starting with the current one. */
  function recordStatuses(): SocketStatus[] {
    const seen: SocketStatus[] = [getSocketStatus()];
    unsubs.push(subscribeSocketStatus(() => seen.push(getSocketStatus())));
    return seen;
  }

  /** The pending attempt closes without ever opening (api down, refused upgrade). */
  async function failAttempt() {
    expect(last().readyState).toBe(0);
    last().serverClose(1006);
    await flush(); // auth probe
  }

  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const fire = (target: EventTarget, type: string) => target.dispatchEvent(new Event(type));

  test("status is open after onopen; reconnecting only after the auth probe resolves", async () => {
    const probe = deferred<boolean>();
    startSocket();
    last().open();
    expect(getSocketStatus()).toBe("open");
    isAuthenticated.mockReturnValueOnce(probe.promise);
    last().serverClose(1001);
    await flush();
    expect(getSocketStatus()).toBe("open"); // not yet: the session may be gone
    expect(FakeWS.all).toHaveLength(1);
    probe.resolve(true);
    await flush();
    expect(getSocketStatus()).toBe("reconnecting");
    await advance(500);
    expect(FakeWS.all).toHaveLength(2);
  });

  test("session gone on close: redirects to /login and never reports reconnecting", async () => {
    const seen = recordStatuses();
    startSocket();
    last().open();
    isAuthenticated.mockResolvedValue(false);
    last().serverClose(1006);
    await flush();
    expect(redirect).toHaveBeenCalledWith("/login");
    await advance(60_000);
    expect(FakeWS.all).toHaveLength(1);
    expect(seen).not.toContain("reconnecting");
    expect(seen).not.toContain("failing");
  });

  test("heartbeat: a ping every 25 s while open", async () => {
    startSocket();
    const ws = last();
    await advance(HEARTBEAT_MS * 2);
    expect(ws.ofType("ping")).toEqual([]); // not before open
    ws.open();
    await advance(HEARTBEAT_MS - 1);
    expect(ws.ofType("ping")).toEqual([]);
    await advance(1);
    expect(ws.ofType("ping")).toEqual([{ type: "ping" }]);
    ws.recv({ type: "pong" });
    await advance(HEARTBEAT_MS);
    expect(ws.ofType("ping")).toHaveLength(2);
    ws.recv({ type: "pong" });
    ws.serverClose(1001);
    await advance(HEARTBEAT_MS * 4); // the next attempt never opens
    expect(ws.ofType("ping")).toHaveLength(2);
    expect(last().ofType("ping")).toEqual([]);
  });

  test("dead connection detected ≤ 60 s: no frame for 55 s forces a reconnect", async () => {
    startSocket();
    const ws = last();
    ws.open();
    await advance(SILENCE_MS - 1);
    expect(ws.closedByClient).toBe(false);
    await advance(60_000 - (SILENCE_MS - 1));
    expect(ws.closedByClient).toBe(true);
    expect(ws.onmessage).toBeNull(); // handlers detached: a late close event changes nothing
    expect(ws.onclose).toBeNull();
    expect(FakeWS.all).toHaveLength(2);
    expect(["reconnecting", "open"]).toContain(getSocketStatus());
  });

  test("any inbound frame (pong included) postpones the forced close", async () => {
    startSocket();
    const ws = last();
    ws.open();
    await advance(50_000);
    ws.recv({ type: "pong" });
    await advance(45_000); // t = 95 s
    ws.recv({ type: "some_future_frame" }); // unknown types still count as life
    await advance(SILENCE_MS - 1); // t = 150 s - 1 ms
    expect(ws.closedByClient).toBe(false);
    expect(FakeWS.all).toHaveLength(1);
    await advance(1);
    expect(ws.closedByClient).toBe(true);
    await advance(500);
    expect(FakeWS.all).toHaveLength(2);
  });

  test("offline event → offline at once; online event → connects at once with backoff reset", async () => {
    startSocket();
    last().open();
    last().serverClose(1001);
    await flush();
    await advance(500);
    await failAttempt(); // next delay 1 s
    await advance(1000);
    await failAttempt(); // next delay 1.5 s
    expect(getSocketStatus()).toBe("reconnecting");

    online = false;
    fire(window, "offline");
    expect(getSocketStatus()).toBe("offline");
    await advance(1500);
    await failAttempt(); // attempts continue; the status stays offline
    expect(getSocketStatus()).toBe("offline");

    const before = FakeWS.all.length;
    online = true;
    fire(window, "online");
    expect(FakeWS.all).toHaveLength(before + 1); // at once, not after the pending 1.5 s
    expect(getSocketStatus()).toBe("reconnecting");
    await failAttempt();
    await advance(499);
    expect(FakeWS.all).toHaveLength(before + 1);
    await advance(1); // backoff restarted at 0.5 s
    expect(FakeWS.all).toHaveLength(before + 2);
    last().open();
    expect(getSocketStatus()).toBe("open");
  });

  test("offline at page load reports offline", () => {
    online = false;
    startSocket();
    expect(getSocketStatus()).toBe("offline");
  });

  test("visible after hidden: ping at once; no frame within 5 s forces a reconnect", async () => {
    startSocket();
    const ws = last();
    ws.open();
    await advance(10_000);
    visible = false;
    fire(document, "visibilitychange");
    expect(ws.ofType("ping")).toEqual([]);
    await advance(2000);

    // Answered probe: nothing happens.
    visible = true;
    fire(document, "visibilitychange");
    expect(ws.ofType("ping")).toHaveLength(1);
    ws.recv({ type: "pong" });
    await advance(VISIBLE_PROBE_MS);
    expect(ws.closedByClient).toBe(false);

    // Unanswered probe: forced close after 5 s.
    visible = false;
    fire(document, "visibilitychange");
    visible = true;
    fire(document, "visibilitychange");
    expect(ws.ofType("ping")).toHaveLength(2);
    await advance(VISIBLE_PROBE_MS - 1);
    expect(ws.closedByClient).toBe(false);
    await advance(1);
    expect(ws.closedByClient).toBe(true);
    await advance(500);
    expect(FakeWS.all).toHaveLength(2);
  });

  test("laptop wake: visible after 8 h of silence reconnects at once and resumes with since=lastSeq", async () => {
    const { ws, sync } = await readyProject();
    ws.recv({ type: "event", project_id: P, event: { seq: 4, type: "project.updated", entity_id: P, version: null, client_mutation_id: null, actor_user_id: "x", payload: snapshot(0).project } });
    expect(sync.lastSeq).toBe(4);
    visible = false;
    fire(document, "visibilitychange");
    vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000); // asleep: no timer ran
    visible = true;
    fire(document, "visibilitychange");
    await flush();
    expect(ws.closedByClient).toBe(true);
    expect(FakeWS.all).toHaveLength(2); // no 5 s probe, no backoff wait
    const ws2 = last();
    ws2.open();
    expect(getSocketStatus()).toBe("open");
    expect(ws2.ofType("subscribe")).toEqual([{ type: "subscribe", project_id: P, since: 4 }]);
  });

  test("5 attempts that never open → failing only once 30 s passed without open; an open resets counter and clock", async () => {
    const seen = recordStatuses();
    startSocket(); // page load: the clock starts here
    const t0 = Date.now();
    let attempts = 0;
    while (Date.now() - t0 < FAILING_MIN_MS) {
      await failAttempt();
      attempts++;
      expect(getSocketStatus()).toBe("reconnecting");
      await advance(BACKOFF_MAX_MS);
    }
    expect(attempts).toBeGreaterThanOrEqual(FAILING_AFTER);
    await failAttempt();
    expect(getSocketStatus()).toBe("failing");

    // Attempts go on while failing; an open resets both.
    await advance(BACKOFF_MAX_MS);
    last().open();
    expect(getSocketStatus()).toBe("open");
    last().serverClose(1001);
    await flush();
    for (let i = 0; i < FAILING_AFTER + 2; i++) {
      await advance(BACKOFF_MAX_MS);
      await failAttempt();
      expect(getSocketStatus()).toBe("reconnecting");
    }
    expect(seen.filter((s) => s === "failing")).toHaveLength(1);
  });

  test("api down for 10 s (deploy) never reaches failing", async () => {
    const seen = recordStatuses();
    startSocket();
    const ws = last();
    ws.open();
    for (let i = 0; i < 24; i++) {
      await advance(HEARTBEAT_MS); // a long-lived connection: 10 minutes
      ws.recv({ type: "pong" });
    }
    expect(FakeWS.all).toHaveLength(1);

    ws.serverClose(1001); // the api restarts
    await flush();
    const backAt = Date.now() + 10_000;
    while (Date.now() < backAt) {
      await advance(BACKOFF_MAX_MS);
      await failAttempt();
    }
    expect(FakeWS.all.length - 1).toBeGreaterThan(FAILING_AFTER); // enough failures to count
    await advance(BACKOFF_MAX_MS);
    last().open();
    expect(getSocketStatus()).toBe("open");
    expect(seen).toContain("reconnecting");
    expect(seen).not.toContain("failing");
  });

  test("retryNow resets the backoff and connects at once", async () => {
    startSocket();
    await failAttempt();
    await advance(500);
    await failAttempt();
    await advance(1000);
    await failAttempt(); // next delay 1.5 s
    const n = FakeWS.all.length;
    retryNow();
    expect(FakeWS.all).toHaveLength(n + 1);
    await failAttempt();
    await advance(499);
    expect(FakeWS.all).toHaveLength(n + 1);
    await advance(1);
    expect(FakeWS.all).toHaveLength(n + 2);
    await advance(5000); // the cancelled 1.5 s timer never fires
    expect(FakeWS.all).toHaveLength(n + 2);
  });

  test("retryNow resets the failure counter: failing goes back to reconnecting", async () => {
    startSocket();
    const t0 = Date.now();
    while (getSocketStatus() !== "failing") {
      await failAttempt();
      await advance(BACKOFF_MAX_MS);
      expect(Date.now() - t0).toBeLessThan(FAILING_MIN_MS + 5 * BACKOFF_MAX_MS);
    }
    retryNow();
    expect(getSocketStatus()).toBe("reconnecting");
    await failAttempt();
    expect(getSocketStatus()).toBe("reconnecting");
  });

  test("retryNow while open keeps the socket and probes it", async () => {
    startSocket();
    const ws = last();
    ws.open();
    retryNow();
    expect(FakeWS.all).toHaveLength(1);
    expect(ws.ofType("ping")).toHaveLength(1);
    expect(getSocketStatus()).toBe("open");
  });

  test("retryNow on a closing socket stops its liveness timers: they never close the new attempt", async () => {
    startSocket();
    const ws1 = last();
    ws1.open();
    retryNow(); // open: probes it, a 5 s probe timer runs
    expect(ws1.ofType("ping")).toHaveLength(1);
    ws1.readyState = 2; // the server started the close handshake; onclose has not fired yet
    retryNow();
    expect(FakeWS.all).toHaveLength(2);
    const ws2 = last();
    await advance(VISIBLE_PROBE_MS + SILENCE_MS); // the new attempt is still connecting
    expect(ws2.closedByClient).toBe(false);
    expect(FakeWS.all).toHaveLength(2);
    ws2.open();
    expect(getSocketStatus()).toBe("open");
  });

  test("retryNow during a close's auth probe: a gone session still goes to /login without reconnecting", async () => {
    const seen = recordStatuses();
    startSocket();
    last().open();
    const probe = deferred<boolean>();
    isAuthenticated.mockReturnValueOnce(probe.promise);
    last().serverClose(1006);
    await flush();
    retryNow(); // e.g. the browser's online event
    expect(FakeWS.all).toHaveLength(1); // waits for the probe
    expect(getSocketStatus()).toBe("open");
    probe.resolve(false);
    await flush();
    expect(redirect).toHaveBeenCalledWith("/login");
    await advance(60_000);
    expect(FakeWS.all).toHaveLength(1);
    expect(seen).not.toContain("reconnecting");
  });

  test("retryNow during a close's auth probe: once the session is fine it connects at once", async () => {
    startSocket();
    last().open();
    const probe = deferred<boolean>();
    isAuthenticated.mockReturnValueOnce(probe.promise);
    last().serverClose(1006);
    await flush();
    retryNow();
    probe.resolve(true);
    await flush();
    expect(getSocketStatus()).toBe("reconnecting");
    expect(FakeWS.all).toHaveLength(2); // no backoff wait
  });

  test("reconnect delay never exceeds 1.5 s", async () => {
    expect(BACKOFF_MAX_MS).toBe(1500);
    startSocket();
    for (let i = 0; i < 10; i++) {
      await failAttempt();
      const n = FakeWS.all.length;
      await advance(BACKOFF_MAX_MS);
      expect(FakeWS.all).toHaveLength(n + 1);
    }
  });

  test("stopping the socket removes the browser listeners", async () => {
    const stop = startSocket();
    last().open();
    stop();
    expect(getSocketStatus()).toBe("connecting");
    online = false;
    fire(window, "offline");
    fire(window, "online");
    fire(document, "visibilitychange");
    await advance(10_000);
    expect(getSocketStatus()).toBe("connecting");
    expect(FakeWS.all).toHaveLength(1);
  });

  test("socket: a subscribed frame with protocol 5 marks the app outdated", async () => {
    startSocket();
    const ws = last();
    ws.open();
    openProject(P, ME);
    retainProject(P);
    ws.recv({ type: "subscribed", project_id: P, seq: 3, protocol: 5 });
    expect(isAppOutdated()).toBe(true);
  });

  test("socket: a loaded snapshot with protocol 5 marks the app outdated (4, 3 and absent do not)", async () => {
    fetchSnapshot.mockResolvedValueOnce({ ...snapshot(3), protocol: 4 });
    const { ws } = await readyProject();
    expect(isAppOutdated()).toBe(false);
    fetchSnapshot.mockResolvedValueOnce({ ...snapshot(3), protocol: 5 });
    ws.recv({ type: "resync_required", project_id: P });
    ws.recv({ type: "subscribed", project_id: P, seq: 3 }); // frame without protocol: only the snapshot says 5
    await flush();
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(isAppOutdated()).toBe(true);
  });

  test("the subscribed frame feeds the server protocol version", async () => {
    startSocket();
    const ws = last();
    ws.open();
    openProject(P, ME);
    retainProject(P);
    ws.recv({ type: "subscribed", project_id: P, seq: 3 }); // an api older than protocol 2: no protocol field
    await flush();
    expect(isAppOutdated()).toBe(false);
    for (const protocol of [2, 3, 4]) {
      ws.recv({ type: "resync_required", project_id: P });
      ws.recv({ type: "subscribed", project_id: P, seq: 3, protocol });
      await flush();
      expect(isAppOutdated()).toBe(false);
    }
    ws.recv({ type: "resync_required", project_id: P });
    ws.recv({ type: "subscribed", project_id: P, seq: 3, protocol: 5 });
    await flush();
    expect(isAppOutdated()).toBe(true);
  });

  test("a reconnect to an api with another protocol reloads the snapshot once (deploy or rollback while the tab is open)", async () => {
    fetchSnapshot.mockResolvedValue({ ...snapshot(3), protocol: 3 });
    const { sync } = await readyProject();
    expect(sync.getState().fase3).toBe(false);
    last().serverClose(1006);
    await advance(2_000);
    const ws = last();
    ws.open();
    expect(ws.ofType("subscribe")).toEqual([{ type: "subscribe", project_id: P, since: 3 }]);
    fetchSnapshot.mockResolvedValue({ ...snapshot(3), protocol: 4, pages: [] });
    ws.recv({ type: "subscribed", project_id: P, seq: 3, protocol: 4 });
    expect(ws.ofType("subscribe").at(-1)).toEqual({ type: "subscribe", project_id: P, since: null });
    ws.recv({ type: "subscribed", project_id: P, seq: 3, protocol: 4 });
    await flush();
    expect(sync.getState()).toMatchObject({ fase3: true, resyncing: false });
    expect(fetchSnapshot).toHaveBeenCalledTimes(2);
    expect(ws.ofType("subscribe")).toHaveLength(2);
    expect(isAppOutdated()).toBe(false);
  });
});
