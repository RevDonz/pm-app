// The one shared WebSocket to /ws (protocol: api/internal/realtime/protocol.go).
//
// Responsibilities:
//   - connect, and reconnect with backoff 0.5s × 2^n capped at 1.5s, with jitter;
//   - an honest status for the UI (spec §5.1): connecting → open → reconnecting,
//     offline (navigator.onLine false) and failing (5 attempts without open AND
//     ≥ 30 s without being open, so a ~10 s deploy restart stays reconnecting);
//   - liveness: ping every 25 s while open, force a reconnect after 55 s without
//     any inbound frame, probe at once when the tab becomes visible again;
//   - per open project, drive its ProjectSync: subscribe with since:null, fetch
//     the snapshot only after "subscribed" (so snapshot.seq >= subscribed.seq),
//     resume with since=lastSeq after a reconnect, reload on resync_required /
//     error internal / a client-detected gap / an api that came back with
//     another protocol, stop on error forbidden;
//   - presence (debounced), notifications, projects_changed, session_revoked;
//   - personal saved views (never in the project event log): the user frame
//     views_changed invalidates ["views", project_id] (personal views are
//     ["views", project_id, meId, "personal"]), and every
//     reconnect invalidates ["views"] (a views_changed may have been missed);
//   - keep outbound frames under the server's inbound limit (burst 20, 5/s).
//
// Browsers hide the HTTP status of a refused upgrade (401, 429), and a dropped
// session can end an open socket too: every close is probed with GET /api/me
// before the status changes; 401 → /login (no connection notice), anything
// else → reconnecting + backoff.

import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ApiError, apiFetch } from "@/lib/api";
import { setServerProtocol } from "@/lib/protocol";
import { projectsKey } from "@/lib/queries";
import type { Notification, Snapshot, UnreadCount } from "@/lib/types";
import { ProjectSync, type SyncEvent } from "./ProjectSync";
import { notificationStore } from "./notifications";

/**
 * connecting: never open yet on this page; open: connected and receiving frames;
 * reconnecting: retrying after a drop; offline: the browser reports no network;
 * failing: retrying, but for long enough that the user needs an explanation.
 */
export type SocketStatus = "connecting" | "open" | "reconnecting" | "offline" | "failing";

export interface PresenceUser {
  user_id: string;
  item_id: string | null;
  /** The page the user has open; absent from an api older than page presence. */
  page_id?: string | null;
}

/** The part of the browser WebSocket this module uses (injectable for tests). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SocketDeps {
  createWebSocket(url: string): WebSocketLike;
  url(): string;
  fetchSnapshot(projectId: string): Promise<Snapshot>;
  fetchUnreadCount(): Promise<number>;
  /** false only when the session is gone (401). */
  isAuthenticated(): Promise<boolean>;
  redirect(url: string): void;
  random(): number;
  /** navigator.onLine (false: certainly no network). */
  isOnline(): boolean;
  /** document.visibilityState === "visible". */
  isVisible(): boolean;
}

export const BACKOFF_BASE_MS = 500;
/** No reconnect wait exceeds this: the notice is gone ≤ 2 s after the api is back. */
export const BACKOFF_MAX_MS = 1_500;
/** Snapshot reload retries back off further: they hit the api, not just the socket. */
const SNAPSHOT_RETRY_MAX_MS = 10_000;
/** A connection that stayed open this long resets the backoff. */
const STABLE_MS = 10_000;
/** Client ping interval while open (the server answers {"type":"pong"}). */
export const HEARTBEAT_MS = 25_000;
/** No inbound frame for this long: the connection is dead, reconnect. */
export const SILENCE_MS = 55_000;
/** A probe ping (tab visible again, late heartbeat) must be answered within this. */
export const VISIBLE_PROBE_MS = 5_000;
/** Consecutive attempts without open before "failing"… */
export const FAILING_AFTER = 5;
/** …and only once the socket has not been open for this long. */
export const FAILING_MIN_MS = 30_000;
/** A hanging GET /api/me must not keep a dead socket reported as open. */
const AUTH_PROBE_TIMEOUT_MS = 3_000;
export const PRESENCE_DEBOUNCE_MS = 300;
export const MAX_SUBSCRIPTIONS = 20;
/** Consecutive failed snapshot fetches before the project shows status "error". */
export const SNAPSHOT_FAILURES_BEFORE_ERROR = 3;
// Below the server's inbound limit (burst 20, 5 msg/s; beyond it: close 1008).
const OUT_BURST = 16;
const OUT_PER_SEC = 4;
/** An unused project stays subscribed this long (navigation back and forth, StrictMode). */
const RELEASE_DELAY_MS = 2000;
const OPEN = 1;

type Timer = ReturnType<typeof setTimeout>;

function defaultDeps(): SocketDeps {
  return {
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    url: () => `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`,
    fetchSnapshot: (id) => apiFetch<Snapshot>(`/api/projects/${encodeURIComponent(id)}/snapshot`),
    fetchUnreadCount: async () => (await apiFetch<UnreadCount>("/api/notifications/unread-count")).unread_count,
    isAuthenticated: async () => {
      try {
        await apiFetch("/api/me");
        return true;
      } catch (err) {
        return !(err instanceof ApiError && err.status === 401);
      }
    },
    redirect: (url) => window.location.assign(url),
    random: Math.random,
    isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    isVisible: () => typeof document === "undefined" || document.visibilityState === "visible",
  };
}

interface Entry {
  sync: ProjectSync;
  refs: number;
  releaseTimer: Timer | null;
  /** A subscribe was sent on the current socket and the subscription has not ended. */
  subscribed: boolean;
  forbidden: boolean;
  /** Bumped to discard an in-flight snapshot fetch. */
  loadToken: number;
  retryTimer: Timer | null;
  retryAttempt: number;
  /** Consecutive failed snapshot fetches. */
  fetchFailures: number;
  presenceItem: string | null;
  presencePage: string | null;
  /** The frame the server last got on this subscription, as JSON; undefined: nothing yet. */
  presenceSent: string | undefined;
  presenceTimer: Timer | null;
}

let deps: SocketDeps = defaultDeps();
let ws: WebSocketLike | null = null;
let status: SocketStatus = "connecting";
let starts = 0;
let queryClient: QueryClient | null = null;
let attempt = 0;
let reconnectTimer: Timer | null = null;
let openedAt: number | null = null;
/** A connection opened since start: later opens are reconnects. */
let openedOnce = false;
/** Session revoked or gone: never reconnect (we are navigating to /login). */
let halted = false;
/** Consecutive connection attempts that never reached open. */
let failures = 0;
/** The last moment the socket was known open (or the page load): the "failing" clock. */
let lastOpenAt = 0;
/** Bumped on every connect/close/stop: an auth probe from an older close is stale. */
let closeGen = 0;
/** The auth probe of the last close is still in flight (no socket, no reconnect timer yet). */
let probing = false;
/** retryNow came during that probe: connect as soon as it says the session is fine. */
let retryAfterProbe = false;
let listening = false;

// Liveness (only while open).
let lastFrameAt = 0;
let lastPingAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let watchdogTimer: Timer | null = null;
let probeTimer: Timer | null = null;

const entries = new Map<string, Entry>();
const statusListeners = new Set<() => void>();
const presence = new Map<string, PresenceUser[]>();
const presenceListeners = new Set<() => void>();
const NO_PRESENCE: PresenceUser[] = [];

// Outbound token bucket. Presence frames coalesce per project while queued.
let tokens = OUT_BURST;
let tokensAt = 0;
let outQueue: Array<{ key: string | null; frame: unknown }> = [];
let outTimer: Timer | null = null;

// --- public API -----------------------------------------------------------------

/** Replaces dependencies (tests; defaults use the browser and apiFetch). */
export function configureSocket(d: Partial<SocketDeps>): void {
  deps = { ...deps, ...d };
}

/** Starts the shared socket (ref-counted). Returns the matching stop function. */
export function startSocket(opts: { queryClient?: QueryClient } = {}): () => void {
  if (opts.queryClient) queryClient = opts.queryClient;
  starts++;
  if (starts === 1) {
    lastOpenAt = Date.now(); // page load starts the "failing" clock
    failures = 0;
    addBrowserListeners();
    if (!halted) {
      refreshUnread(); // initial count, even if /ws is unreachable
      setStatus("connecting"); // or offline
    }
  }
  if (!ws && !reconnectTimer && !halted) connect();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    starts--;
    if (starts === 0) teardown();
  };
}

export function getSocketStatus(): SocketStatus {
  return status;
}

export function subscribeSocketStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function useSocketStatus(): SocketStatus {
  return useSyncExternalStore(subscribeSocketStatus, getSocketStatus, () => "connecting");
}

/**
 * "Coba lagi" (and the browser's online event): reset the backoff and the
 * failure counter and connect at once. An open socket is kept and probed;
 * while the auth probe of a close is in flight, connect right after it.
 */
export function retryNow(): void {
  if (halted || starts === 0) return;
  const tried = openedOnce || failures > 0;
  attempt = 0;
  failures = 0;
  if (ws && isOpen()) {
    setStatus("open");
    probe();
    return;
  }
  if (!ws && probing) {
    // A close is still being checked: a gone session must reach /login without a reconnecting notice.
    retryAfterProbe = true;
    if (status === "failing") setStatus("reconnecting"); // a notice is up already: show that the button worked
    return;
  }
  if (ws) {
    // An attempt still in flight may be stuck on the old network. A closing socket (opened, close handshake
    // pending) never reaches onClose once abandoned: stop its timers here, or they close the new attempt.
    stopLiveness();
    clearOutbound();
    for (const e of entries.values()) e.subscribed = false;
    abandon(ws);
  }
  ws = null;
  setStatus(tried ? "reconnecting" : "connecting");
  connect();
}

/** Gets or creates the ProjectSync of a project. Pair with retainProject/releaseProject. */
export function openProject(projectId: string, myUserId: string): ProjectSync {
  const cur = entries.get(projectId);
  if (cur && cur.sync.myUserId === myUserId) return cur.sync;
  if (cur) dispose(projectId, cur);
  const e: Entry = {
    sync: new ProjectSync(projectId, myUserId),
    refs: 0,
    releaseTimer: null,
    subscribed: false,
    forbidden: false,
    loadToken: 0,
    retryTimer: null,
    retryAttempt: 0,
    fetchFailures: 0,
    presenceItem: null,
    presencePage: null,
    presenceSent: undefined,
    presenceTimer: null,
  };
  entries.set(projectId, e);
  scheduleRelease(projectId, e); // dropped unless retained (render without commit)
  return e.sync;
}

export function retainProject(projectId: string): void {
  const e = entries.get(projectId);
  if (!e) return;
  e.refs++;
  if (e.releaseTimer) {
    clearTimeout(e.releaseTimer);
    e.releaseTimer = null;
  }
  subscribeEntry(e, projectId);
}

export function releaseProject(projectId: string): void {
  const e = entries.get(projectId);
  if (!e) return;
  e.refs = Math.max(0, e.refs - 1);
  if (e.refs === 0) scheduleRelease(projectId, e);
}

/** "Coba lagi" after a failed first load: reload the snapshot now instead of waiting for the backoff. */
export function retryProject(projectId: string): void {
  const e = entries.get(projectId);
  if (e) resync(e, projectId);
}

/** The item whose detail panel is open in the project (null: none). Debounced. */
export function setPresence(projectId: string, itemId: string | null): void {
  const e = entries.get(projectId);
  if (!e) return;
  e.presenceItem = itemId;
  schedulePresence(projectId, e);
}

/** The page whose editor is open in the project (null: none). Goes out with the open item in the same debounced message. */
export function setPagePresence(projectId: string, pageId: string | null): void {
  const e = entries.get(projectId);
  if (!e) return;
  e.presencePage = pageId;
  schedulePresence(projectId, e);
}

export function getPresence(projectId: string): PresenceUser[] {
  return presence.get(projectId) ?? NO_PRESENCE;
}

export function subscribePresence(listener: () => void): () => void {
  presenceListeners.add(listener);
  return () => {
    presenceListeners.delete(listener);
  };
}

export function usePresence(projectId: string): PresenceUser[] {
  return useSyncExternalStore(
    subscribePresence,
    () => getPresence(projectId),
    () => NO_PRESENCE,
  );
}

/** Closes everything and restores defaults. Tests only. */
export function _resetSocketForTests(): void {
  teardown();
  for (const [id, e] of entries) dispose(id, e);
  entries.clear();
  presence.clear();
  starts = 0;
  halted = false;
  queryClient = null;
  deps = defaultDeps();
  notificationStore.reset();
}

// --- connection -----------------------------------------------------------------

/** Sets the status; while the browser reports no network, anything but open reads offline. */
function setStatus(s: SocketStatus) {
  publishStatus(s !== "open" && !deps.isOnline() ? "offline" : s);
}

function publishStatus(s: SocketStatus) {
  if (s === status) return;
  status = s;
  statusListeners.forEach((l) => l());
}

function isOpen(): boolean {
  return ws !== null && ws.readyState === OPEN;
}

function backoff(n: number, max = BACKOFF_MAX_MS): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** n, max) * (0.5 + 0.5 * deps.random());
}

function connect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  closeGen++;
  probing = false;
  retryAfterProbe = false;
  openedAt = null;
  let opened = false;
  const sock = deps.createWebSocket(deps.url());
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    opened = true;
    onOpen();
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    onFrame();
    handleFrame(ev.data);
  };
  sock.onclose = () => {
    if (ws === sock) onClose(opened);
  };
  sock.onerror = null; // always followed by close
}

/** Detaches a socket we give up on, so its late events change nothing, and closes it. */
function abandon(sock: WebSocketLike) {
  sock.onopen = null;
  sock.onmessage = null;
  sock.onclose = null;
  sock.onerror = null;
  try {
    sock.close();
  } catch {
    /* already closing */
  }
}

function onOpen() {
  openedAt = Date.now();
  lastOpenAt = openedAt;
  failures = 0;
  tokens = OUT_BURST;
  tokensAt = openedAt;
  setStatus("open");
  startLiveness();
  for (const [id, e] of entries) {
    e.subscribed = false;
    e.presenceSent = undefined;
    if (e.refs > 0) subscribeEntry(e, id);
  }
  // Notifications and views_changed frames sent while we were away were missed:
  // refetch the count, and refetch personal views (shared ones come with the
  // project's snapshot/event resume).
  if (openedOnce) {
    refreshUnread();
    void queryClient?.invalidateQueries({ queryKey: VIEWS_KEY });
  }
  openedOnce = true;
}

function refreshUnread() {
  deps
    .fetchUnreadCount()
    .then((n) => notificationStore.setUnreadCount(n))
    .catch(() => {
      /* the badge keeps its last value; the next reconnect retries */
    });
}

/**
 * A socket ended (or we gave up on it). The status changes only after the auth
 * probe: a gone session goes to /login without any connection notice.
 * `immediate`: reconnect without the backoff wait (waking from sleep).
 */
function onClose(opened: boolean, immediate = false) {
  ws = null;
  stopLiveness();
  clearOutbound();
  for (const e of entries.values()) e.subscribed = false;
  if (opened) lastOpenAt = Date.now(); // it was open until now
  if (halted || starts === 0) return;
  const gen = ++closeGen;
  probing = true;
  retryAfterProbe = false;
  void probeAuth().then((ok) => {
    if (gen !== closeGen || halted || starts === 0) return;
    probing = false;
    const retry = retryAfterProbe;
    retryAfterProbe = false;
    if (!ok) return halt();
    if (!opened && !retry) failures++; // a retry reset the counter after this close
    setStatus(isFailing() ? "failing" : "reconnecting");
    if (immediate || retry) connect();
    else scheduleReconnect();
  });
}

/** false only on a 401; network errors, 5xx and a hanging request count as authenticated. */
function probeAuth(): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), AUTH_PROBE_TIMEOUT_MS);
    deps.isAuthenticated().then(
      (ok) => {
        clearTimeout(timer);
        resolve(ok);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

function isFailing(): boolean {
  return failures >= FAILING_AFTER && Date.now() - lastOpenAt >= FAILING_MIN_MS;
}

function scheduleReconnect() {
  if (openedAt !== null && Date.now() - openedAt >= STABLE_MS) attempt = 0;
  const delay = backoff(attempt);
  attempt++;
  reconnectTimer = setTimeout(connect, delay);
}

function halt() {
  halted = true;
  closeGen++;
  probing = false;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const sock = ws;
  ws = null;
  stopLiveness();
  clearOutbound();
  sock?.close();
  deps.redirect("/login");
}

function teardown() {
  closeGen++;
  probing = false;
  retryAfterProbe = false;
  removeBrowserListeners();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const sock = ws;
  ws = null;
  stopLiveness();
  clearOutbound();
  sock?.close(1000, "client stopped");
  attempt = 0;
  failures = 0;
  openedOnce = false;
  // Logout is an SPA navigation: the next user must not see these.
  notificationStore.reset();
  for (const e of entries.values()) {
    e.subscribed = false;
    if (e.retryTimer) clearTimeout(e.retryTimer);
    e.retryTimer = null;
    if (e.presenceTimer) clearTimeout(e.presenceTimer);
    e.presenceTimer = null;
  }
  publishStatus("connecting");
}

// --- liveness -------------------------------------------------------------------

function startLiveness() {
  stopLiveness();
  lastFrameAt = Date.now();
  lastPingAt = 0;
  heartbeatTimer = setInterval(ping, HEARTBEAT_MS);
  scheduleWatchdog(SILENCE_MS);
}

function stopLiveness() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (watchdogTimer) clearTimeout(watchdogTimer);
  if (probeTimer) clearTimeout(probeTimer);
  heartbeatTimer = watchdogTimer = probeTimer = null;
}

function ping() {
  lastPingAt = Date.now();
  send({ type: "ping" }, "ping");
}

/** Any inbound frame proves the connection alive. */
function onFrame() {
  lastFrameAt = Date.now();
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = null;
  if (!watchdogTimer) scheduleWatchdog(SILENCE_MS); // stopped by a probe that got answered
}

function scheduleWatchdog(ms: number) {
  if (watchdogTimer) clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(checkSilence, ms);
}

function checkSilence() {
  watchdogTimer = null;
  if (!isOpen()) return;
  const now = Date.now();
  const silent = now - lastFrameAt;
  if (silent < SILENCE_MS) return scheduleWatchdog(SILENCE_MS - silent);
  // 55 s without a frame. With a ping unanswered for 5 s the connection is dead;
  // without one our own heartbeat ran late (a throttled background tab): ask first.
  if (lastPingAt > lastFrameAt && now - lastPingAt >= VISIBLE_PROBE_MS) return forceClose(false);
  probe();
}

/** Ping now; no frame within 5 s → forced reconnect. */
function probe() {
  if (!isOpen()) return;
  ping();
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(() => {
    probeTimer = null;
    forceClose(false);
  }, VISIBLE_PROBE_MS);
}

/** Gives up on an open socket that went silent: handled as a close of an opened socket. */
function forceClose(immediate: boolean) {
  const sock = ws;
  if (!sock) return;
  abandon(sock);
  onClose(true, immediate);
}

// --- browser events -------------------------------------------------------------

function onBrowserOffline() {
  setStatus("offline");
}

function onBrowserOnline() {
  retryNow();
}

function onVisibilityChange() {
  if (!deps.isVisible() || !isOpen()) return;
  // Back from sleep: the socket is almost surely dead; reconnect without waiting.
  if (Date.now() - lastFrameAt >= SILENCE_MS) return forceClose(true);
  probe();
}

function addBrowserListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("online", onBrowserOnline);
  window.addEventListener("offline", onBrowserOffline);
  document.addEventListener("visibilitychange", onVisibilityChange);
}

function removeBrowserListeners() {
  if (!listening) return;
  listening = false;
  window.removeEventListener("online", onBrowserOnline);
  window.removeEventListener("offline", onBrowserOffline);
  document.removeEventListener("visibilitychange", onVisibilityChange);
}

// --- outbound -------------------------------------------------------------------

function send(frame: unknown, key: string | null = null) {
  if (!isOpen()) return;
  const queued = key === null ? -1 : outQueue.findIndex((q) => q.key === key);
  if (queued >= 0) outQueue[queued] = { key, frame };
  else outQueue.push({ key, frame });
  drain();
}

function drain() {
  const now = Date.now();
  tokens = Math.min(OUT_BURST, tokens + ((now - tokensAt) * OUT_PER_SEC) / 1000);
  tokensAt = now;
  while (outQueue.length > 0 && tokens >= 1 && ws && isOpen()) {
    tokens--;
    ws.send(JSON.stringify(outQueue.shift()!.frame));
  }
  if (outQueue.length > 0 && !outTimer) {
    outTimer = setTimeout(
      () => {
        outTimer = null;
        drain();
      },
      Math.ceil(((1 - tokens) * 1000) / OUT_PER_SEC),
    );
  }
}

function clearOutbound() {
  outQueue = [];
  if (outTimer) clearTimeout(outTimer);
  outTimer = null;
}

// --- per project ----------------------------------------------------------------

function scheduleRelease(projectId: string, e: Entry) {
  if (e.releaseTimer) clearTimeout(e.releaseTimer);
  e.releaseTimer = setTimeout(() => {
    e.releaseTimer = null;
    if (e.refs === 0) dispose(projectId, e);
  }, RELEASE_DELAY_MS);
}

function dispose(projectId: string, e: Entry) {
  if (entries.get(projectId) !== e) return;
  if (e.subscribed) send({ type: "unsubscribe", project_id: projectId });
  for (const t of [e.releaseTimer, e.retryTimer, e.presenceTimer]) if (t) clearTimeout(t);
  e.subscribed = false;
  e.loadToken++;
  entries.delete(projectId);
  if (presence.delete(projectId)) presenceListeners.forEach((l) => l());
  // A slot may have freed up for a project waiting on the subscription cap.
  for (const [id, other] of entries) if (other.refs > 0) subscribeEntry(other, id);
}

function subscribedCount(): number {
  let n = 0;
  for (const e of entries.values()) if (e.subscribed) n++;
  return n;
}

/** Subscribes a retained project that is not subscribed on this socket yet. */
function subscribeEntry(e: Entry, projectId: string) {
  if (e.forbidden || e.subscribed || !isOpen() || e.retryTimer) return;
  if (subscribedCount() >= MAX_SUBSCRIPTIONS) return;
  let since: number | null = null;
  if (e.sync.ready) since = e.sync.lastSeq;
  else {
    e.sync.beginResync();
    e.loadToken++;
  }
  sendSubscribe(e, projectId, since);
}

function sendSubscribe(e: Entry, projectId: string, since: number | null) {
  // Presence must never reach the server ahead of its subscription.
  outQueue = outQueue.filter((q) => q.key !== presenceKey(projectId));
  e.subscribed = true;
  send({ type: "subscribe", project_id: projectId, since });
  // The server counts a connection as present only after a presence frame,
  // and keeps it per subscription: always (re)send it, item_id null on the board.
  e.presenceSent = undefined;
  schedulePresence(projectId, e);
}

function presenceKey(projectId: string): string {
  return `presence:${projectId}`;
}

/** Reload: resubscribe with since:null; the snapshot is fetched once "subscribed" arrives. */
function resync(e: Entry, projectId: string) {
  if (e.retryTimer) clearTimeout(e.retryTimer);
  e.retryTimer = null;
  if (e.forbidden) return;
  e.sync.beginResync();
  e.loadToken++;
  if (!isOpen()) {
    e.subscribed = false; // the next open subscribes with since:null
    return;
  }
  if (!e.subscribed && subscribedCount() >= MAX_SUBSCRIPTIONS) return;
  sendSubscribe(e, projectId, null);
}

function scheduleRetry(e: Entry, projectId: string) {
  if (e.retryTimer) clearTimeout(e.retryTimer);
  e.sync.beginResync(); // keep showing the last good board, but stop applying
  e.loadToken++;
  e.retryTimer = setTimeout(() => {
    e.retryTimer = null;
    resync(e, projectId);
  }, backoff(e.retryAttempt++, SNAPSHOT_RETRY_MAX_MS));
}

function forbid(e: Entry, projectId: string) {
  if (e.subscribed) send({ type: "unsubscribe", project_id: projectId });
  e.forbidden = true;
  e.subscribed = false;
  e.loadToken++;
  if (e.retryTimer) clearTimeout(e.retryTimer);
  e.retryTimer = null;
  e.sync.markForbidden();
  invalidateProjects();
}

function loadSnapshot(e: Entry, projectId: string) {
  const token = ++e.loadToken;
  deps.fetchSnapshot(projectId).then(
    (s) => {
      if (token !== e.loadToken || entries.get(projectId) !== e) return;
      setServerProtocol(s.protocol); // absent on an api older than protocol 2
      e.sync.setSnapshot(s);
      e.retryAttempt = 0;
      e.fetchFailures = 0;
      afterSync(e, projectId);
    },
    (err) => {
      if (token !== e.loadToken || entries.get(projectId) !== e) return;
      if (err instanceof ApiError && err.status === 401) return halt();
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return forbid(e, projectId);
      e.fetchFailures++;
      scheduleRetry(e, projectId);
      // Keep retrying, but let the UI say so ("Gagal memuat ulang task. Mencoba lagi…").
      if (e.fetchFailures >= SNAPSHOT_FAILURES_BEFORE_ERROR) e.sync.markError();
    },
  );
}

function afterSync(e: Entry, projectId: string) {
  if (e.sync.needsReload) resync(e, projectId);
}

function schedulePresence(projectId: string, e: Entry) {
  if (e.presenceTimer) clearTimeout(e.presenceTimer);
  e.presenceTimer = setTimeout(() => {
    e.presenceTimer = null;
    if (!e.subscribed || !isOpen()) return;
    // page_id only while a page is open: without it the frame is the one every api version knows.
    const frame = { type: "presence", project_id: projectId, item_id: e.presenceItem, ...(e.presencePage !== null && { page_id: e.presencePage }) };
    const json = JSON.stringify(frame);
    if (e.presenceSent === json) return;
    e.presenceSent = json;
    send(frame, presenceKey(projectId));
  }, PRESENCE_DEBOUNCE_MS);
}

/** TanStack Query key root of saved views; personal ones are ["views", projectId, meId, "personal"]. */
const VIEWS_KEY = ["views"] as const;

function invalidateProjects() {
  void queryClient?.invalidateQueries({ queryKey: projectsKey });
}

// --- inbound --------------------------------------------------------------------

type Frame =
  | { type: "subscribed"; project_id: string; seq: number; protocol?: number }
  | { type: "event"; project_id: string; event: SyncEvent }
  | { type: "resync_required"; project_id: string }
  | { type: "presence"; project_id: string; users: PresenceUser[] | null }
  | { type: "notification"; notification: Notification }
  | { type: "session_revoked" }
  | { type: "error"; code: string; project_id?: string }
  | { type: "projects_changed" }
  | { type: "views_changed"; project_id?: string }
  | { type: "pong" };

function handleFrame(data: unknown) {
  let f: Frame;
  try {
    f = JSON.parse(String(data)) as Frame;
  } catch {
    return;
  }
  switch (f.type) {
    case "subscribed": {
      setServerProtocol(f.protocol); // absent on an api older than protocol 2
      const e = entries.get(f.project_id);
      if (!e?.subscribed) return;
      e.sync.onSubscribed(f.seq, f.protocol);
      if (!e.sync.ready) loadSnapshot(e, f.project_id);
      afterSync(e, f.project_id);
      return;
    }
    case "event": {
      const e = entries.get(f.project_id);
      if (!e?.subscribed) return;
      e.sync.onEvent(f.event);
      afterSync(e, f.project_id);
      return;
    }
    case "resync_required": {
      const e = entries.get(f.project_id);
      if (!e) return;
      e.subscribed = false; // ended by the server
      resync(e, f.project_id);
      return;
    }
    case "error": {
      const e = f.project_id ? entries.get(f.project_id) : undefined;
      if (!e || !f.project_id) return;
      if (f.code === "forbidden") {
        e.subscribed = false; // ended by the server
        forbid(e, f.project_id);
      } else if (f.code === "internal") {
        e.subscribed = false; // ended by the server; retry after a backoff
        scheduleRetry(e, f.project_id);
      } else if (f.code === "too_many_subscriptions") {
        e.subscribed = false; // refused; retried on the next connection
      }
      // bad_request, not_subscribed: no subscription changed.
      return;
    }
    case "presence": {
      if (!entries.has(f.project_id)) return;
      presence.set(f.project_id, f.users ?? NO_PRESENCE);
      presenceListeners.forEach((l) => l());
      return;
    }
    case "notification":
      notificationStore.push(f.notification);
      return;
    case "projects_changed":
      invalidateProjects();
      return;
    case "views_changed":
      // The owner's personal views changed (another tab, or this one): any of
      // the user's projects, open here or not.
      if (typeof f.project_id === "string" && f.project_id !== "") {
        void queryClient?.invalidateQueries({ queryKey: [...VIEWS_KEY, f.project_id] });
      }
      return;
    case "session_revoked":
      halt();
      return;
    default:
      return; // pong
  }
}
