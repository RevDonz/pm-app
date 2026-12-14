import http from "node:http";
import v8 from "node:v8";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Hocuspocus, type Connection, type Document, type WebSocketLike } from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import * as Y from "yjs";
import { AccessChecker } from "./access.js";
import type { ApiClient, CheckFailure, LoadResult } from "./api.js";
import { filterAwareness } from "./awareness.js";
import { clientIp, rateKey } from "./clientip.js";
import type { Config } from "./config.js";
import { createInternalServer, type Controls, type InternalServer } from "./internal.js";
import { JtiCache } from "./jti.js";
import {
  CLOSE,
  CLOSE_GRACE_MS,
  CLOSE_UPDATE,
  DEFAULT_LIMITS,
  MAX_LOAD_MS,
  MAX_MESSAGE_BYTES,
  REVOCATION_WINDOW_MS,
  SIZE_MEASURE_INTERVAL_MS,
  WindowCounter,
  WorkBudget,
  type Limits,
} from "./limits.js";
import { ranOut, withDeadline } from "./deadline.js";
import { inspectUpdate, type Decoded } from "./gate.js";
import { log } from "./log.js";
import { Rechecker, type Triple } from "./recheck.js";
import { DocRegistry } from "./registry.js";
import { applyAndFill, FILL_BYTES, nestsTooDeep, normalizePage, REPAIR_ORIGIN } from "./repair.js";
import { DB_ORIGIN, DocSaver } from "./saver.js";
import { encodeStateless } from "./stateless.js";
import { EXP_TOLERANCE_MS, TokenError, verifyToken, type Claims } from "./token.js";

export { MAX_MESSAGE_BYTES };

/** The only WebSocket path (Caddy routes `/collab*` here unchanged). */
export const WS_PATH = "/collab";
/**
 * P12: where Hocuspocus can only report an authentication failure, its reason is
 * the decimal close code (the socket is also closed with that code when the
 * whole connection is refused).
 */
export const AUTH_REFUSED_REASON = String(CLOSE.UNAUTHORIZED);
export const LOAD_REFUSED_REASON = String(CLOSE.LOAD_REFUSED);
export const PAGE_DELETED_REASON = String(CLOSE.PAGE_DELETED);
export const BUSY_REASON = String(CLOSE.BUSY);
/** P12: malformed message. */
export const CLOSE_MALFORMED = CLOSE.MALFORMED;
/** SIGTERM: how long the shutdown waits for Go to answer the final stores. */
export const SHUTDOWN_FLUSH_MS = 20_000;
/**
 * The only document names collab serves. The provider's `sessionAwareness`
 * (name + "\0" + session id) is off by default and must stay off in the web.
 */
const DOCUMENT_NAME = /^page:[0-9a-f-]{36}$/;
const MAX_NAME_BYTES = 64;
/** Hocuspocus close codes mapped to P12 (see `mapHocuspocusClose`). */
const HP_RESET_CONNECTION = 4205;
const HP_CONNECTION_TIMEOUT = 4408;
const PAGE_FULL = encodeStateless({ type: "page_full" });
const PAGE_BUSY = encodeStateless({ type: "page_busy" });
/** A Go token's lifetime: its issue time is exp − 60 s. */
const TOKEN_LIFETIME_MS = 60_000;
/** Below this, deleting all there is takes well under the time limit of an update. */
const SMALL_PAGE_BYTES = 128 * 1024;
/**
 * A token issued up to this long after a revocation still counts as older than
 * it: exp has whole seconds and the Go and collab clocks may differ (the exp
 * tolerance).
 */
const REVOCATION_SLACK_MS = EXP_TOLERANCE_MS;

/** The connection context set by onAuthenticate. */
export type CollabContext = {
  userId: string;
  sessionId: string;
  projectId: string;
  pageId: string;
  mode: "write" | "read";
};

export type Collab = {
  /** Starts the WebSocket listener on BIND:PORT, the internal one on INTERNAL_BIND:INTERNAL_PORT, and the 60 s re-check. */
  listen(): Promise<void>;
  /**
   * Stops accepting upgrades, closes every connection, stores every dirty page
   * without debounce (waiting at most `flushTimeoutMs`, default 20 s), stops the
   * listeners. Idempotent.
   */
  shutdown(flushTimeoutMs?: number): Promise<void>;
  /** The bound WebSocket address (null before listen). */
  address(): AddressInfo | null;
  /** The bound internal address (null before listen). */
  internalAddress(): AddressInfo | null;
  readonly hocuspocus: Hocuspocus<CollabContext>;
  readonly registry: DocRegistry;
  readonly controls: Controls;
  readonly rechecker: Rechecker;
};

export type CollabDeps = {
  api: ApiClient;
  /** Clock for token checks (ms); Date.now by default. */
  now?: () => number;
  /** Retry sleep of the savers (tests); setTimeout by default. */
  sleep?: (ms: number) => Promise<void>;
  /** Smaller budgets for tests; the spec values by default. */
  limits?: Partial<Limits>;
  /** V8 heap in use (tests); process.memoryUsage().heapUsed by default. */
  heapUsed?: () => number;
  /** V8 heap limit (tests); v8.getHeapStatistics().heap_size_limit by default. */
  heapSizeLimit?: number;
};

/** When collab heard of a revocation, and its number. */
type Revocation = { at: number; seq: number };

/** Go's answer about opening a connection, or why there is no (current) one. */
type Verdict = "allowed" | "refused" | CheckFailure;

/** A connection let in without an answer; `badSince`: start of an unbroken run of bad answers. */
type Unverified = { c: CollabContext; badSince: number | null };

/** Per-socket state: admission, budgets, identity. */
type Sock = {
  ws: WebSocket;
  ip: string;
  /** Hocuspocus's id of this socket, known after the first authentication. */
  socketId: string | null;
  /** At least one document authenticated on this socket. */
  authed: boolean;
  /** It counts against the pre-auth limits (until it shows a valid token). */
  preauthSlot: boolean;
  /** Key for per-IP limits (IPv6 grouped by /64). */
  ipKey: string;
  /** Documents authenticated on this socket (per-user document cap). */
  docs: Set<string>;
  /** Per document: the last revocation noted before Go was asked about this connection. */
  checkedAt: Map<string, number>;
  /** Documents it was let into without an answer from Go: asked again every 5 s. */
  unverified: Map<string, Unverified>;
  /** Close sent: nothing it still sends is processed, and it no longer counts. */
  closing: boolean;
  /** Its slots (pre-auth, per user, per process) have been given back. */
  released: boolean;
  /** Hocuspocus's connection object for this socket. */
  conn: { handleMessage(data: Uint8Array): void } | null;
  /** Update messages for documents not ready yet (still loading), by document name. */
  held: Map<string, Uint8Array[]>;
  heldMessages: number;
  heldBytes: number;
  /** Set by the first valid token, before Go has confirmed it (`authed`). */
  userId: string | null;
  sessionId: string | null;
  preMessages: number;
  preBytes: number;
  preTimer: NodeJS.Timeout | null;
  messages: WindowCounter;
  bytes: WindowCounter;
  awareness: WindowCounter;
  /** Update messages that build on a change which has not arrived, by document name. */
  gaps: Map<string, Uint8Array[]>;
  gapMessages: number;
  gapBytes: number;
  gapTimer: NodeJS.Timeout | null;
  closed: boolean;
};

/**
 * Embeds Hocuspocus behind our own http.Server and a `ws` server in noServer mode
 * (P13), so path, Origin, pre-authentication and global limits run before
 * Hocuspocus sees a byte: an upgrade on another path is 404 and a foreign or
 * missing Origin is 403, both as plain HTTP responses, never a WebSocket.
 */
export function createCollab(cfg: Config, deps: CollabDeps): Collab {
  const now = deps.now ?? Date.now;
  const lim: Limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const heapUsed = deps.heapUsed ?? (() => process.memoryUsage().heapUsed);
  const heapSizeLimit = deps.heapSizeLimit ?? v8.getHeapStatistics().heap_size_limit;
  if (lim.maxHeapUsedBytes >= heapSizeLimit) {
    // A gate above the real limit would never fire before an OOM.
    throw new Error(`heap gate ${lim.maxHeapUsedBytes} must be below the V8 heap limit ${heapSizeLimit}`);
  }
  const jti = new JtiCache();
  const registry = new DocRegistry(lim.rejectedKeepMs);
  const work = new WorkBudget(lim.workMsPerMin);
  const sockByRequest = new WeakMap<Request, Sock>();
  const sockBySocketId = new Map<string, Sock>();
  const socks = new Set<Sock>();
  const preauthByIp = new Map<string, number>();
  let preauthTotal = 0;
  const socksByUser = new Map<string, Set<Sock>>();
  // Open documents per user: docName → number of the user's sockets on it.
  const docsByUser = new Map<string, Map<string, number>>();
  // New documents admitted by onAuthenticate whose load has not started yet.
  const reserved = new Map<string, NodeJS.Timeout>();
  // Pages the pre-apply gate closed to new updates (the saver keeps storing).
  const gateFull = new Set<string>();
  const lastMeasure = new Map<string, number>();
  // Recent revocations (recheck, disconnect, evict), numbered in the order they were
  // noted: an answer Go gave before one is asked for again.
  const revoked = {
    project: new Map<string, Revocation>(),
    session: new Map<string, Revocation>(),
    user: new Map<string, Revocation>(),
    page: new Map<string, Revocation>(),
  };
  let revocations = 0;
  const access = new AccessChecker(deps.api, lim.accessCheckTimeoutMs);
  // Estimated encoded state size per loaded page, for the pre-apply size gate.
  const docBytes = new Map<string, number>();
  // Documents Hocuspocus is unloading, kept from beforeUnloadDocument to afterUnloadDocument.
  const unloading = new Map<string, Y.Doc>();

  const docName = (pageId: string) => `page:${pageId}`;
  const pageIdOf = (documentName: string) => documentName.slice("page:".length);

  /**
   * Closes a socket: from now on nothing it sends is processed and it no longer
   * counts against any limit; a client that ignores the close handshake is cut
   * after CLOSE_GRACE_MS.
   */
  function closeSock(sock: Sock, code: number | undefined, reason: string | undefined): void {
    if (sock.closed || sock.closing) return;
    sock.closing = true;
    release(sock);
    sock.ws.close(code, reason);
    setTimeout(() => sock.ws.terminate(), CLOSE_GRACE_MS).unref();
  }

  /** Gives the socket's slots back (once). */
  function release(sock: Sock): void {
    if (sock.released) return;
    sock.released = true;
    socks.delete(sock);
    if (sock.preTimer) clearTimeout(sock.preTimer);
    releasePreauth(sock);
    if (sock.userId) {
      const set = socksByUser.get(sock.userId);
      set?.delete(sock);
      if (set && set.size === 0) socksByUser.delete(sock.userId);
      const docs = docsByUser.get(sock.userId);
      for (const d of sock.docs) {
        const n = (docs?.get(d) ?? 1) - 1;
        if (n <= 0) docs?.delete(d);
        else docs?.set(d, n);
      }
      if (docs && docs.size === 0) docsByUser.delete(sock.userId);
    }
  }

  function noteRevocation(kind: keyof typeof revoked, id: string): void {
    const t = Date.now();
    for (const map of Object.values(revoked)) {
      for (const [k, r] of map) if (t - r.at > REVOCATION_WINDOW_MS) map.delete(k);
    }
    revocations += 1;
    revoked[kind].set(id, { at: t, seq: revocations });
  }

  /** The revocations noted in the last 65 s that may concern this connection. */
  function revocationsFor(c: CollabContext): Revocation[] {
    const t = Date.now();
    return [
      revoked.project.get(c.projectId),
      revoked.session.get(c.sessionId),
      revoked.user.get(c.userId),
      revoked.page.get(c.pageId),
    ].filter((r): r is Revocation => r !== undefined && t - r.at <= REVOCATION_WINDOW_MS);
  }

  /** True when a revocation that may concern this connection was noted after number `seq`. */
  function revokedAfter(c: CollabContext, seq: number): boolean {
    return revocationsFor(c).some((r) => r.seq > seq);
  }

  /** True when a revocation that may concern this token happened after it was issued. */
  function revokedSinceIssue(c: CollabContext, exp: number): boolean {
    const issuedAt = exp * 1000 - TOKEN_LIFETIME_MS;
    return revocationsFor(c).some((r) => issuedAt <= r.at + REVOCATION_SLACK_MS);
  }

  /**
   * Asks Go whether the connection may be opened in its mode; asks again when a
   * revocation that may concern it was noted meanwhile, because the answer may
   * predate it. `seq` is the last revocation the answer covers. No answer that
   * covers every revocation in time: `api_slow`.
   */
  async function confirmAccess(c: CollabContext): Promise<{ verdict: Verdict; seq: number }> {
    const until = Date.now() + lim.accessCheckTimeoutMs;
    for (;;) {
      const seq = revocations;
      const mode = await access.check({ pageId: c.pageId, userId: c.userId, sessionId: c.sessionId });
      if (mode !== "write" && mode !== "read" && mode !== "none") return { verdict: mode, seq };
      if (mode === "none" || (mode === "read" && c.mode === "write")) return { verdict: "refused", seq };
      if (!revokedAfter(c, seq)) return { verdict: "allowed", seq };
      if (Date.now() >= until) return { verdict: "api_slow", seq };
    }
  }

  // Runs only while some connection is unverified.
  let unverifiedTimer: NodeJS.Timeout | null = null;
  function markUnverified(sock: Sock, documentName: string, c: CollabContext): void {
    sock.unverified.set(documentName, { c, badSince: null });
    if (unverifiedTimer) return;
    let running = false;
    unverifiedTimer = setInterval(() => {
      if (running) return;
      running = true;
      void recheckUnverified().finally(() => (running = false));
    }, lim.unverifiedRecheckMs).unref();
  }

  function stopUnverified(): void {
    if (unverifiedTimer) clearInterval(unverifiedTimer);
    unverifiedTimer = null;
  }

  /**
   * Asks again about the connections let in without an answer, through the same
   * bounded calls as the connects. Unreachable or slow: they stay, and are asked
   * about again in 5 s. Nothing but bad answers for 30 s (a wrong secret does not
   * mend itself): closed 4503 like a connect would be; what was typed stays with
   * the saver.
   */
  async function recheckUnverified(): Promise<void> {
    const open = [...socks].flatMap((sock) => [...sock.unverified].map(([name, entry]) => ({ sock, name, entry })));
    if (open.length === 0) return stopUnverified();
    let closed = 0;
    await Promise.all(
      open.map(async ({ sock, name, entry }) => {
        const { verdict, seq } = await confirmAccess(entry.c);
        if (sock.closed || sock.closing) return;
        if (verdict === "bad_answer") {
          entry.badSince ??= now();
          if (now() - entry.badSince < lim.unverifiedMaxBadMs) return;
          log.warn("collab connection closed", { code: CLOSE.BUSY, reason: "access_check_failed", check: verdict, ip: sock.ip });
          return closeSock(sock, CLOSE.BUSY, "");
        }
        entry.badSince = null;
        if (verdict === "allowed") {
          sock.unverified.delete(name);
          sock.checkedAt.set(name, seq);
        } else if (verdict === "refused") {
          closeSock(sock, CLOSE.FORBIDDEN, "");
          closed += 1;
        }
      }),
    );
    if (closed > 0) log.info("collab unverified connections closed", { sockets: closed });
  }

  function unreserve(name: string): void {
    const timer = reserved.get(name);
    if (timer) clearTimeout(timer);
    reserved.delete(name);
  }

  function forget(pageId: string): void {
    docBytes.delete(pageId);
    gateFull.delete(pageId);
    lastMeasure.delete(pageId);
  }

  /** The page in the form this version knows (see repair.ts). */
  function normalize(pageId: string, document: Y.Doc, origin: unknown, why: string): void {
    const done = normalizePage(document, origin);
    if (done.converted + done.filled > 0) log.info("collab page repaired", { pageId, reason: why, ...done });
  }

  /**
   * An update could not be applied completely: the document in memory cannot be
   * trusted any more. It is thrown away, everybody connects again and the page is
   * loaded from Go; what was not saved yet is in the tabs, which send it again.
   * `before`, the page as it was before that update, is kept and stored when
   * there was something unsaved: its writer's tab may be gone.
   */
  function abandon(pageId: string, before: Uint8Array | null): void {
    const name = docName(pageId);
    const document = hocuspocus.documents.get(name);
    closePage(pageId, CLOSE.BUSY, "");
    const saver = registry.get(pageId);
    if (before && saver) {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, before, DB_ORIGIN);
      registry.retain(pageId, copy, saver);
    } else registry.drop(pageId);
    forget(pageId);
    // Now, so that nobody who comes back meets it while its last socket is closing.
    hocuspocus.documents.delete(name);
    document?.destroy();
  }

  /** Closes every socket that has a connection to the page, with a code (4410 …). */
  function closePage(pageId: string, code: number, reason: string): number {
    const doc = hocuspocus.documents.get(docName(pageId));
    const hit = new Set<Sock>();
    for (const conn of doc?.getConnections() ?? []) {
      const s = sockBySocketId.get(conn.socketId);
      if (s) hit.add(s);
    }
    for (const s of hit) closeSock(s, code, reason);
    return hit.size;
  }

  function newSaver(pageId: string, doc: Y.Doc): DocSaver {
    return new DocSaver({
      pageId,
      doc,
      api: deps.api,
      sleep: deps.sleep,
      broadcast: (msg) => hocuspocus.documents.get(docName(pageId))?.broadcastStateless(encodeStateless(msg)),
      close: (code, reason) => {
        // 410: the page is deleted. Drop it without saving and close its connections.
        registry.drop(pageId);
        forget(pageId);
        closePage(pageId, code, reason);
      },
      onIdle: () => registry.dropIfClean(pageId),
      merge: (target, state) => {
        // Two processes' states can each fit and not fit together; after a
        // rollback the other one may even be newer.
        Y.applyUpdate(target, state, DB_ORIGIN);
        normalize(pageId, target, REPAIR_ORIGIN, "merge");
      },
    });
  }

  /** Refuses the connection: the reason reaches the provider (P12), then the socket closes with the code. */
  function refuse(sock: Sock | undefined, code: number, why: string, check?: CheckFailure): never {
    log.warn("collab connection refused", { code, reason: why, check, ip: sock?.ip ?? "" });
    // The reason goes out first (Hocuspocus sends it when the hook throws), then the close.
    if (sock) {
      sock.closing = true;
      release(sock);
      setImmediate(() => {
        sock.ws.close(code, "");
        setTimeout(() => sock.ws.terminate(), CLOSE_GRACE_MS).unref();
      });
    }
    throw { reason: String(code) };
  }

  const hocuspocus: Hocuspocus<CollabContext> = new Hocuspocus<CollabContext>({
    name: "pm-app-collab",
    quiet: true,
    // G21: onStoreDocument only requests a store (T15); spec values.
    debounce: 2_000,
    maxDebounce: 10_000,
    // Backstops behind collab's own pre-auth limits (which run first and close
    // with the P12 codes; Hocuspocus's own closes are mapped too).
    authenticationTimeout: lim.preauthTimeoutMs + 1_000,
    maxUnauthenticatedQueueSize: lim.preauthMaxBytes,
    maxUnauthenticatedQueueMessages: lim.preauthMaxMessages,
    maxPendingDocuments: 2,

    async onAuthenticate({ token, documentName, connectionConfig, request, socketId }) {
      const sock = sockByRequest.get(request);
      let claims;
      try {
        claims = verifyToken(token, cfg.collabTokenSecret, documentName, now(), jti);
      } catch (e) {
        log.warn("collab token refused", { code: e instanceof TokenError ? e.code : "bad_format", ip: sock?.ip ?? "" });
        // No `message`: Hocuspocus prints errors that have one.
        throw { reason: AUTH_REFUSED_REASON };
      }
      if (!sock || sock.closed || sock.closing) throw { reason: AUTH_REFUSED_REASON };
      // One socket carries one user and one session.
      if ((sock.userId && sock.userId !== claims.uid) || (sock.sessionId && sock.sessionId !== claims.sid)) {
        refuse(sock, CLOSE.UNAUTHORIZED, "identity_changed");
      }
      // G77: at most 10 connections per user, those still waiting for Go included
      // (a pile of saved tokens must not hold more sockets than that).
      let userSocks = socksByUser.get(claims.uid);
      if (!userSocks?.has(sock) && (userSocks?.size ?? 0) >= lim.maxConnPerUser) {
        refuse(sock, CLOSE.RATE_LIMITED, "per_user");
      }
      if (!userSocks) socksByUser.set(claims.uid, (userSocks = new Set()));
      userSocks.add(sock);
      // Fixed before anything is awaited: a second token on this socket meets it.
      sock.userId = claims.uid;
      sock.sessionId = claims.sid;
      // No longer anonymous: waiting for Go must not use up the address's pre-auth
      // slots. The 5 s limit and the queue limits still run until `authed`.
      releasePreauth(sock);
      const context: CollabContext = {
        userId: claims.uid,
        sessionId: claims.sid,
        projectId: claims.prj,
        pageId: claims.pid,
        mode: claims.m === "w" ? "write" : "read",
      };
      // Every connect is checked with Go: a saved token outlives a revocation
      // whose push was lost. With the api unreachable or slow, only a token older
      // than a revocation collab knows of is refused (an api restart locks nobody
      // out); the others are let in and asked about again every 5 s. Any other
      // failure (a wrong secret, a 500) never lets anybody in.
      const { verdict, seq } = await confirmAccess(context);
      if (sock.closed || sock.closing) throw { reason: AUTH_REFUSED_REASON };
      if (verdict === "refused") refuse(sock, CLOSE.FORBIDDEN, "revoked");
      if (verdict === "bad_answer") refuse(sock, CLOSE.BUSY, "access_check_failed", verdict);
      const verified = verdict === "allowed";
      if (!verified && revokedSinceIssue(context, claims.exp)) refuse(sock, CLOSE.BUSY, "revocation_check_failed", verdict);
      // From here to the end nothing is awaited, so connects that waited for Go
      // together cannot pass a limit together.
      // Plan addition (AppSec L2): at most 20 distinct documents per user.
      const userDocs = docsByUser.get(claims.uid);
      if (!userDocs?.has(documentName) && (userDocs?.size ?? 0) >= lim.maxDocsPerUser) refuse(sock, CLOSE.RATE_LIMITED, "docs_per_user");
      // G77 global gate: documents in memory (retained and reserved ones included),
      // unsaved budget, heap. Joining a document already in memory adds none.
      const inMemory =
        hocuspocus.documents.has(documentName) ||
        hocuspocus.loadingDocuments.has(documentName) ||
        reserved.has(documentName) ||
        registry.get(claims.pid) !== undefined;
      if (!inMemory && registry.size + hocuspocus.loadingDocuments.size + reserved.size >= lim.maxDocs) refuse(sock, CLOSE.BUSY, "max_docs");
      if (registry.budgetBytes() > lim.maxUnsavedBytes) refuse(sock, CLOSE.BUSY, "max_unsaved");
      if (heapUsed() > lim.maxHeapUsedBytes) refuse(sock, CLOSE.BUSY, "max_heap");
      // Reserve the document slot until its load starts, so the next
      // authentication cannot pass the gate on the same slot (CR M6).
      if (!inMemory) {
        reserved.set(
          documentName,
          setTimeout(() => reserved.delete(documentName), 10_000).unref(),
        );
      }

      if (!sock.authed) {
        sock.authed = true;
        if (sock.preTimer) clearTimeout(sock.preTimer);
      }
      if (!sock.docs.has(documentName)) {
        sock.docs.add(documentName);
        let docs = docsByUser.get(claims.uid);
        if (!docs) docsByUser.set(claims.uid, (docs = new Map()));
        docs.set(documentName, (docs.get(documentName) ?? 0) + 1);
      }
      sock.checkedAt.set(documentName, seq);
      if (!verified) {
        log.warn("collab connection accepted without an access check", { reason: verdict });
        markUnverified(sock, documentName, context);
      }
      sock.socketId = socketId;
      sockBySocketId.set(socketId, sock);
      // Read mode: Hocuspocus answers every update with "not applied".
      if (claims.m === "r") connectionConfig.readOnly = true;
      return context;
    },

    /**
     * Load through the api (§5.6.7): 403/404 → 4404, 410 → 4410, a project other
     * than the token's → 4401 (checked before any state reaches the document).
     * With the api unreachable a retained page is served from memory (the token
     * already proved access ≤ 65 s ago; its project must match), else 4503.
     */
    async onLoadDocument({ documentName, document, context }) {
      const pageId = context.pageId;
      if (!pageId || documentName !== docName(pageId)) throw { reason: AUTH_REFUSED_REASON };
      // A new document for this name: any stash of an earlier, aborted unload is stale.
      unloading.delete(documentName);
      // Hocuspocus now lists it as loading; the reservation has done its job.
      unreserve(documentName);
      // Captured before the load: the retained copy may be stored and dropped while
      // the load is in flight, and the DB state the load returns may predate that store.
      const retained = registry.retainedDoc(pageId);
      const retainedProject = registry.projectOf(pageId);
      let res: LoadResult;
      try {
        res = await deps.api.load(pageId);
      } catch {
        res = { kind: "unavailable", status: 0 };
      }
      switch (res.kind) {
        case "no_grant":
        case "not_found":
          log.warn("collab load refused", { pageId, status: res.kind === "no_grant" ? 403 : 404 });
          throw { reason: LOAD_REFUSED_REASON };
        case "deleted":
          registry.drop(pageId);
          throw { reason: PAGE_DELETED_REASON };
        case "unavailable": {
          if (!retained) {
            log.warn("collab load failed", { pageId, status: res.status });
            throw { reason: BUSY_REASON };
          }
          if (retainedProject !== context.projectId) {
            log.warn("collab load project mismatch", { pageId });
            throw { reason: AUTH_REFUSED_REASON };
          }
          break;
        }
        case "ok":
          if (res.projectId !== context.projectId) {
            // A token for one project must never open a page of another (G73).
            log.warn("collab load project mismatch", { pageId });
            throw { reason: AUTH_REFUSED_REASON };
          }
          if (res.state.byteLength > 0) {
            const { state } = res;
            try {
              withDeadline(MAX_LOAD_MS, () => {
                Y.applyUpdate(document, state, DB_ORIGIN);
                // collab never stores one, and neither we nor a browser could handle it.
                if (nestsTooDeep(document)) throw new Error("nested too deep");
                // Nobody is connected yet: the moment to turn what this version does
                // not know into text. Not an unsaved change (a viewer may be the only
                // one here): the same state gives the same result again, and the next
                // edit stores it.
                normalize(pageId, document, DB_ORIGIN, "load");
              });
            } catch (err) {
              log.error("collab stored state not applicable", { pageId, error: ranOut(err) ? "took too long" : err instanceof Error ? err : String(err) });
              throw { reason: BUSY_REASON };
            }
          }
          break;
      }
      const takenOver = registry.takeOver(pageId, document);
      let saver = takenOver;
      if (!saver) {
        // Dropped during the load, i.e. stored: DB state (CRDT merge, idempotent),
        // possibly newer than what the load returned.
        if (retained) Y.applyUpdate(document, Y.encodeStateAsUpdate(retained), DB_ORIGIN);
        saver = newSaver(pageId, document);
      }
      // max: an in-flight store of the retained saver may have landed already.
      if (res.kind === "ok") saver.baseRev = Math.max(saver.baseRev, res.contentRev);
      registry.track(pageId, saver, context.projectId);
      // The two can fit by themselves and not together.
      if (retained) normalize(pageId, document, DB_ORIGIN, "load");
      docBytes.set(pageId, Y.encodeStateAsUpdate(document).byteLength);
      if (takenOver) saver.retryNow(); // a save Go refused may pass now
    },

    /** G21: the debounce (2 s, at most 10 s) only requests a store. */
    async onStoreDocument({ documentName }) {
      registry.get(pageIdOf(documentName))?.markDirty();
    },

    /** Attribution: only changes that came from a connection (never DB merges). */
    async onChange({ documentName, connection, context }) {
      if (connection && context?.userId) registry.get(pageIdOf(documentName))?.noteEditor(context.userId);
    },

    /** G77/G81: own user only, ≤ 4 KiB per client, ≤ 5 updates/s per socket. */
    async beforeHandleAwareness({ connection, context, states, removedClients, document }) {
      const sock = connection ? sockBySocketId.get(connection.socketId) : undefined;
      if (!sock || !context?.userId || !sock.awareness.hit(Date.now())) {
        states.clear();
        removedClients.clear();
        return;
      }
      filterAwareness({
        userId: context.userId,
        states,
        removedClients,
        current: document.awareness.getStates() as Map<number, Record<string, unknown>>,
        maxBytes: lim.awarenessMaxBytes,
      });
    },

    async beforeUnloadDocument({ documentName, document }) {
      unloading.set(documentName, document);
    },

    /**
     * A connection attached: if Hocuspocus aborted an unload of this document,
     * forget its stash; the socket's held updates for it now pass the guards.
     */
    async connected({ documentName, socketId }) {
      unloading.delete(documentName);
      releaseHeld(socketId, documentName);
    },

    /**
     * Hocuspocus has unloaded the document (it can still abort before this, e.g.
     * when a connection arrives, so nothing is decided in beforeUnloadDocument).
     * Unsaved: the registry keeps a copy and the saver keeps going (P15). A dirty
     * saver is never dropped: without a stash it is retained from its own document.
     */
    async afterUnloadDocument({ documentName }) {
      const doc = unloading.get(documentName);
      unloading.delete(documentName);
      const pageId = pageIdOf(documentName);
      forget(pageId);
      const saver = registry.get(pageId);
      if (!saver || registry.retainedDoc(pageId)) return;
      if (saver.dirty) registry.retain(pageId, doc ?? saver.document, saver);
      else registry.drop(pageId);
    },
  });

  /**
   * Hocuspocus attaches the connection right after this resolves. A re-check or
   * a disconnect only sees attached connections, so one that was still loading
   * is checked here, before it gets a byte of the document; its own updates are
   * held until it is attached. With a revocation noted and no answer: refused.
   */
  const createDocument = hocuspocus.createDocument.bind(hocuspocus);
  hocuspocus.createDocument = async (documentName, request, socketId, connectionConfig, context) => {
    for (;;) {
      let document;
      try {
        document = await createDocument(documentName, request, socketId, connectionConfig, context);
      } catch (err) {
        // The load was refused, for everybody who was waiting for it. Hocuspocus
        // only tells the provider; the provider then waits on an open socket.
        const waiting = sockBySocketId.get(socketId);
        const reason = (err as { reason?: unknown } | null)?.reason;
        const code = typeof reason === "string" && /^4\d{3}$/.test(reason) ? Number(reason) : CLOSE.BUSY;
        if (!waiting || waiting.closing) throw { reason: String(code) };
        refuse(waiting, code, "load");
      }
      // The client has gone: Hocuspocus attaches, detaches and unloads by itself.
      const sock = sockBySocketId.get(socketId);
      if (!sock || !context) return document;
      let verdict: Verdict = "allowed";
      if (!sock.closing) {
        if (!revokedAfter(context, sock.checkedAt.get(documentName) ?? 0)) return document;
        const answer = await confirmAccess(context);
        verdict = answer.verdict;
        sock.checkedAt.set(documentName, answer.seq);
        if (verdict === "allowed") sock.unverified.delete(documentName);
      }
      if (verdict === "allowed" && !sock.closing) continue; // once more: the document may have been unloaded meanwhile
      // Not attached, so nobody may be left on the document. Not at once: a
      // colleague checked in the same call attaches in this turn of the event loop,
      // and Hocuspocus's createDocument returns an existing document without
      // looking at unloadingDocuments, so an immediate unload could interleave with
      // that attach and destroy the document under the colleague.
      setImmediate(() => void hocuspocus.unloadDocument(document));
      // Being closed (e.g. for another page on this socket) but maybe still open: send nothing.
      if (sock.closing) throw { reason: AUTH_REFUSED_REASON };
      if (verdict === "refused") refuse(sock, CLOSE.FORBIDDEN, "revoked");
      refuse(sock, CLOSE.BUSY, "revocation_check_failed", verdict === "allowed" ? undefined : verdict);
    }
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });

  const server = http.createServer((_req, res) => {
    // Plain HTTP on the WebSocket port: nothing to see.
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": "0" });
    res.end();
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  let closing = false;

  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const ip = clientIp(req, cfg.trustedProxies);
    // Compare the raw path (never parsed as a URL: "//collab" is not "/collab").
    const path = (req.url ?? "").split("?", 1)[0];
    if (path !== WS_PATH) return refuseUpgrade(socket, 404, "path", ip);
    if (req.headers.origin !== cfg.baseUrl) return refuseUpgrade(socket, 403, "origin", ip);
    if (closing) return refuseUpgrade(socket, 503, "shutting_down", ip);
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, req, ip));
  });

  /** Gives the socket's pre-auth slot back (once). */
  function releasePreauth(sock: Sock): void {
    if (!sock.preauthSlot) return;
    sock.preauthSlot = false;
    const key = sock.ipKey;
    const n = (preauthByIp.get(key) ?? 1) - 1;
    if (n <= 0) preauthByIp.delete(key);
    else preauthByIp.set(key, n);
    preauthTotal = Math.max(0, preauthTotal - 1);
  }

  function attach(ws: WebSocket, req: http.IncomingMessage, ip: string): void {
    ws.on("error", (err: Error) => log.warn("collab socket error", { error: err, ip }));
    const ipKey = rateKey(ip);
    const reject = (code: number, why: string) => {
      log.warn("collab connection refused", { code, reason: why, ip });
      ws.close(code, "");
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    };
    // G77: per process (accepted sockets that are not closing, pre-auth ones
    // included), then before authentication per IP (IPv6 per /64) and in all.
    if (socks.size >= lim.maxConnPerProcess) return reject(CLOSE.BUSY, "per_process");
    if ((preauthByIp.get(ipKey) ?? 0) >= lim.preauthPerIp) return reject(CLOSE.RATE_LIMITED, "preauth_per_ip");
    if (preauthTotal >= lim.preauthGlobal) return reject(CLOSE.RATE_LIMITED, "preauth_global");
    preauthByIp.set(ipKey, (preauthByIp.get(ipKey) ?? 0) + 1);
    preauthTotal += 1;

    const sock: Sock = {
      ws,
      ip,
      socketId: null,
      authed: false,
      preauthSlot: true,
      ipKey,
      docs: new Set(),
      checkedAt: new Map(),
      unverified: new Map(),
      closing: false,
      released: false,
      conn: null,
      held: new Map(),
      heldMessages: 0,
      heldBytes: 0,
      userId: null,
      sessionId: null,
      preMessages: 0,
      preBytes: 0,
      preTimer: null,
      messages: new WindowCounter(1_000, lim.maxMsgPerSec),
      bytes: new WindowCounter(60_000, lim.maxBytesPerMin),
      awareness: new WindowCounter(1_000, lim.awarenessPerSec),
      gaps: new Map(),
      gapMessages: 0,
      gapBytes: 0,
      gapTimer: null,
      closed: false,
    };
    socks.add(sock);
    sock.preTimer = setTimeout(() => {
      if (!sock.authed) {
        log.warn("collab connection refused", { code: CLOSE.UNAUTHORIZED, reason: "auth_timeout", ip });
        closeSock(sock, CLOSE.UNAUTHORIZED, "");
      }
    }, lim.preauthTimeoutMs);
    sock.preTimer.unref();

    // Hocuspocus gets a fetch Request with no query and only the headers it may
    // need, so neither a query string nor a cookie reaches a hook or a log.
    const headers = new Headers();
    for (const name of ["origin", "user-agent"]) {
      const v = req.headers[name];
      if (typeof v === "string") {
        try {
          headers.set(name, v);
        } catch {
          // Not a valid header value for fetch: leave it out.
        }
      }
    }
    const request = new Request(`http://collab.invalid${WS_PATH}`, { headers });
    sockByRequest.set(request, sock);

    // Hocuspocus closes with its own codes; map them to P12.
    const like: WebSocketLike = {
      send: (data) => ws.send(data as Uint8Array),
      close: (code?: number, reason?: string) => closeSock(sock, mapHocuspocusClose(code, sock.authed), reason),
      get readyState() {
        return ws.readyState;
      },
    };
    const conn = hocuspocus.handleConnection(like, request, {} as CollabContext);
    sock.conn = conn;

    ws.on("message", (data: RawData, isBinary: boolean) => {
      // A socket we are closing is not listened to any more (CR I2).
      if (sock.closed || sock.closing) return;
      if (!isBinary) return closeSock(sock, 1003, "binary only");
      const bytes = toBytes(data);
      const t = Date.now();
      // G77 per connection: ≤ 30 messages/s and ≤ 4 MiB/min.
      if (!sock.messages.hit(t) || !sock.bytes.hit(t, bytes.byteLength)) {
        log.warn("collab connection closed", { code: CLOSE.RATE_LIMITED, reason: "rate", ip });
        return closeSock(sock, CLOSE.RATE_LIMITED, "");
      }
      // G77 before authentication: ≤ 8 messages and ≤ 64 KiB.
      if (!sock.authed) {
        sock.preMessages += 1;
        sock.preBytes += bytes.byteLength;
        if (sock.preMessages > lim.preauthMaxMessages || sock.preBytes > lim.preauthMaxBytes) {
          log.warn("collab connection closed", { code: CLOSE.RATE_LIMITED, reason: "preauth_queue", ip });
          return closeSock(sock, CLOSE.RATE_LIMITED, "");
        }
      }
      // Every message names its document first; Hocuspocus prints that name in
      // some warnings, so anything but "page:<uuid>" is closed here (no log
      // injection). A Yjs update must decode, or the socket is closed 4400
      // before the update can touch the document.
      const head = readHead(bytes);
      if (!head || !DOCUMENT_NAME.test(head.name)) {
        log.warn("collab message refused", { reason: "document_name", ip });
        return closeSock(sock, CLOSE.MALFORMED, "malformed message");
      }
      // Not ready (document still loading, or this socket not attached yet): hold
      // it, so it later passes the same guards instead of being applied unguarded
      // by Hocuspocus's own queue (CR residual). Dropping it would leave the
      // provider counting an unsynced change forever.
      if (head.update) return ready(sock, head.name) ? deliver(sock, head.name, bytes, head) : hold(sock, head.name, bytes);
      conn.handleMessage(bytes);
    });
    ws.on("pong", () => conn.touch());
    ws.on("close", (code: number, reason: Buffer) => {
      sock.closed = true;
      if (sock.gapTimer) clearTimeout(sock.gapTimer);
      release(sock);
      if (sock.socketId) sockBySocketId.delete(sock.socketId);
      conn.handleClose({ code, reason: reason.toString("utf8") });
    });
  }

  /** The document is loaded, has its saver, and this socket's connection is attached to it. */
  function ready(sock: Sock, name: string): boolean {
    const doc = hocuspocus.documents.get(name);
    if (!doc || !registry.get(pageIdOf(name)) || !sock.socketId) return false;
    return doc.getConnections().some((c) => c.socketId === sock.socketId);
  }

  /** Holds an update until the document is ready; ≤ 8 messages / 64 KiB per socket, else 4429. */
  function hold(sock: Sock, name: string, bytes: Uint8Array): void {
    if (sock.heldMessages + 1 > lim.preauthMaxMessages || sock.heldBytes + bytes.byteLength > lim.preauthMaxBytes) {
      log.warn("collab connection closed", { code: CLOSE.RATE_LIMITED, reason: "held_queue", ip: sock.ip });
      return closeSock(sock, CLOSE.RATE_LIMITED, "");
    }
    let list = sock.held.get(name);
    if (!list) sock.held.set(name, (list = []));
    list.push(bytes);
    sock.heldMessages += 1;
    sock.heldBytes += bytes.byteLength;
  }

  /** The document is ready for this socket: its held updates go through the guards, in order. */
  function releaseHeld(socketId: string, name: string): void {
    const sock = sockBySocketId.get(socketId);
    const list = sock?.held.get(name);
    if (!sock || !list) return;
    sock.held.delete(name);
    for (const bytes of list) {
      sock.heldMessages -= 1;
      sock.heldBytes -= bytes.byteLength;
      if (sock.closing || sock.closed) return;
      const head = readHead(bytes);
      if (head) deliver(sock, name, bytes, head);
    }
  }

  /** An update for a document that is ready: through the guards, and on to Hocuspocus (which confirms it). */
  function deliver(sock: Sock, name: string, bytes: Uint8Array, { update, sync }: Head): void {
    if (!update) return;
    const answer = admitUpdate(sock, name, update);
    if (answer === "gap") return holdGap(sock, name, bytes);
    if (answer === "refused") return;
    sock.conn?.handleMessage(bytes);
    if (sync) void sayIfSaved(sock, name);
    // It may be what others were waiting for.
    const waiting = sock.gaps.get(name);
    if (!waiting) return;
    sock.gaps.delete(name);
    for (const b of waiting) {
      sock.gapMessages -= 1;
      sock.gapBytes -= b.byteLength;
    }
    for (const b of waiting) {
      if (sock.closing || sock.closed) return;
      deliver(sock, name, b, readHead(b)!);
    }
    if (sock.gapMessages === 0 && sock.gapTimer) {
      clearTimeout(sock.gapTimer);
      sock.gapTimer = null;
    }
  }

  /**
   * `saved` goes to whoever is connected when a store succeeds. A client that has
   * just connected and sent what it had hears it now when nothing is unsaved; else
   * the next store tells it.
   */
  async function sayIfSaved(sock: Sock, name: string): Promise<void> {
    const own = hocuspocus.documents.get(name)?.getConnections().find((c) => c.socketId === sock.socketId);
    if (!own || own.readOnly) return;
    await own.waitForPendingMessages(); // the confirmation of its changes goes first
    const saver = registry.get(pageIdOf(name));
    if (saver?.saved && !sock.closing && !sock.closed) own.sendStateless(encodeStateless({ type: "saved", content_rev: saver.baseRev }));
  }

  /** Holds an update that builds on a missing one; too much or for too long: the client connects again and sends everything. */
  function holdGap(sock: Sock, name: string, bytes: Uint8Array): void {
    const resync = () => {
      log.info("collab connection closed", { code: CLOSE_UPDATE.resync.code, reason: "missing_changes", ip: sock.ip });
      closeSock(sock, CLOSE_UPDATE.resync.code, CLOSE_UPDATE.resync.reason);
    };
    if (sock.gapMessages + 1 > lim.gapMessages || sock.gapBytes + bytes.byteLength > lim.gapBytes) return resync();
    const list = sock.gaps.get(name);
    if (list) list.push(bytes);
    else sock.gaps.set(name, [bytes]);
    sock.gapMessages += 1;
    sock.gapBytes += bytes.byteLength;
    sock.gapTimer ??= setTimeout(resync, lim.gapMs).unref();
  }

  /**
   * The guards in front of a document, then the update itself.
   *
   * - Schema (gate.ts): what no editor of ours sends closes the socket, 4400, or
   *   4406 "schema" when a newer version's tab could have sent it.
   * - G22: an update that would take the document past 2 MiB is not applied. The
   *   page is then closed to new updates from any connection (they get
   *   `page_full`), but the saver keeps storing the state it has: only Go's 413
   *   stops saving (CR C1). The exact size is measured at most once per second per
   *   page; in between an update whose estimate is over gets `page_busy` (CR M3 /
   *   AppSec M3). Go's 200,000 nodes do not fit in 2 MiB.
   * - Time: everything done here counts for the person who sent it.
   */
  function admitUpdate(sock: Sock, name: string, update: Uint8Array): "applied" | "gap" | "refused" {
    const pageId = pageIdOf(name);
    const doc = hocuspocus.documents.get(name);
    const saver = registry.get(pageId);
    const own = doc?.getConnections().find((c) => c.socketId === sock.socketId);
    if (!doc || !saver || !own) return "refused"; // only called when ready
    const person = sock.userId ?? "";
    const refuseWith = ({ code, reason }: { code: number; reason: string }, why: string) => {
      log.warn("collab message refused", { code, reason: why, pageId, ip: sock.ip });
      closeSock(sock, code, reason);
      return "refused" as const;
    };
    if (work.spent(person, Date.now())) return refuseWith(CLOSE_UPDATE.work, "too_much_work");
    const started = performance.now();
    let applying = false;
    let before: Uint8Array | null = null;
    try {
      const decoded = decode(update);
      if (!decoded) return refuseWith(CLOSE_UPDATE.malformed, "malformed_update");
      if (own.readOnly) return "applied"; // Hocuspocus never applies a reader's update
      if (saver.full || gateFull.has(pageId)) {
        own.sendStateless(PAGE_FULL);
        return "refused";
      }
      const verdict = inspectUpdate(doc, update, decoded);
      if (verdict.kind === "gap") return "gap";
      if (verdict.kind === "refused") return refuseWith(verdict.schema ? CLOSE_UPDATE.schema : CLOSE_UPDATE.hostile, verdict.reason);
      if (!fits(pageId, doc, own, update, verdict.empty * FILL_BYTES)) return "refused";
      // Applied here, with Hocuspocus's own connection origin (same broadcast,
      // attribution and store hooks), so a failure is seen: y-protocols swallows
      // apply errors. The message Hocuspocus then handles re-applies nothing.
      const apply = () => {
        const filled = applyAndFill(doc, update, verdict.created, { source: "connection" as const, connection: own });
        // The gate lets nothing in that Yjs would keep for later; its retry of such things has crashed the process.
        if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("the update was not applied completely");
        return filled;
      };
      // Copying a page takes too long to do it for every key.
      if (saver.dirty && !isSmall(update, decoded, docBytes.get(pageId) ?? 0)) before = Y.encodeStateAsUpdate(doc);
      applying = true;
      const filled = isSmall(update, decoded, docBytes.get(pageId) ?? 0) ? apply() : withDeadline(lim.updateMs, apply);
      if (filled > 0) {
        docBytes.set(pageId, (docBytes.get(pageId) ?? 0) + filled * FILL_BYTES);
        log.info("collab page repaired", { pageId, reason: "update", filled });
      }
      return "applied";
    } catch (err) {
      const late = ranOut(err);
      log.error("collab update failed", { pageId, ip: sock.ip, error: late ? "took too long" : err instanceof Error ? err : String(err) });
      // Before the apply the document has not been touched: only the sender goes.
      if (!applying) return refuseWith(CLOSE_UPDATE.hostile, "it could not be looked at");
      if (late) {
        work.add(person, lim.workMsPerMin, Date.now());
        closeSock(sock, CLOSE_UPDATE.work.code, CLOSE_UPDATE.work.reason);
      }
      abandon(pageId, before);
      return "refused";
    } finally {
      work.add(person, performance.now() - started, Date.now());
    }
  }

  /** The size limit of a page (`fill`: what the repair will add); tells the client when the update is not taken. */
  function fits(pageId: string, doc: Document, own: Connection, update: Uint8Array, fill: number): boolean {
    const added = update.byteLength + fill;
    let size = docBytes.get(pageId) ?? 0;
    if (size + added > lim.maxDocStateBytes) {
      const t = Date.now();
      if (t - (lastMeasure.get(pageId) ?? -Infinity) < SIZE_MEASURE_INTERVAL_MS) {
        // Not known to be full: a distinct signal (CR N2).
        own.sendStateless(PAGE_BUSY);
        return false;
      }
      lastMeasure.set(pageId, t);
      const current = Y.encodeStateAsUpdate(doc);
      size = current.byteLength;
      docBytes.set(pageId, size);
      if (size + added > lim.maxDocStateBytes && Y.mergeUpdates([current, update]).byteLength + fill > lim.maxDocStateBytes) {
        gateFull.add(pageId);
        log.warn("collab page full", { pageId, bytes: size });
        doc.broadcastStateless(PAGE_FULL);
        return false;
      }
    }
    docBytes.set(pageId, size + update.byteLength);
    return true;
  }

  // --- Go → collab controls and the re-check ---

  /** Connected (page, user, session) triples, of one project when given. */
  function collect(projectId?: string): Triple[] {
    const byKey = new Map<string, Triple & { all: Set<Sock>; writers: Set<Sock> }>();
    for (const doc of hocuspocus.documents.values()) {
      for (const conn of doc.getConnections()) {
        const ctx = conn.context as CollabContext;
        if (!ctx?.userId || (projectId && ctx.projectId !== projectId)) continue;
        const sock = sockBySocketId.get(conn.socketId);
        if (!sock) continue;
        const key = `${ctx.pageId}/${ctx.userId}/${ctx.sessionId}`;
        let t = byKey.get(key);
        if (!t) {
          const all = new Set<Sock>();
          const writers = new Set<Sock>();
          t = {
            pageId: ctx.pageId,
            userId: ctx.userId,
            sessionId: ctx.sessionId,
            projectId: ctx.projectId,
            hasWriter: false,
            all,
            writers,
            closeAll: (code) => all.forEach((s) => closeSock(s, code, "")),
            closeWriters: (code) => writers.forEach((s) => closeSock(s, code, "")),
          };
          byKey.set(key, t);
        }
        t.all.add(sock);
        if (!conn.readOnly) {
          t.writers.add(sock);
          t.hasWriter = true;
        }
      }
    }
    return [...byKey.values()];
  }

  const rechecker = new Rechecker({
    api: deps.api,
    collect,
    flush: (pageIds, timeoutMs) => registry.flushPages(pageIds, timeoutMs),
  });

  // One Go-triggered re-check per project at a time; a request during a run queues one more.
  const projectRechecks = new Map<string, { again: boolean }>();
  function recheckProject(projectId: string): void {
    const running = projectRechecks.get(projectId);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    projectRechecks.set(projectId, state);
    void (async () => {
      try {
        do {
          state.again = false;
          // Go-triggered: the grant is already gone → check and close first, then flush.
          await rechecker.runOnce(projectId, { flushFirst: false });
        } while (state.again);
      } finally {
        projectRechecks.delete(projectId);
      }
    })();
  }

  const controls: Controls = {
    recheck(projectId) {
      noteRevocation("project", projectId);
      recheckProject(projectId);
    },
    disconnect(by) {
      if ("userId" in by) noteRevocation("user", by.userId);
      else noteRevocation("session", by.sessionId);
      let n = 0;
      for (const s of [...socks]) {
        if (!s.authed) continue;
        if ("userId" in by ? s.userId === by.userId : s.sessionId === by.sessionId) {
          closeSock(s, CLOSE.FORBIDDEN, "");
          n += 1;
        }
      }
      log.info("collab disconnect", { by: "userId" in by ? "user" : "session", sockets: n });
      return n;
    },
    evict(pageId, actorUserId) {
      // The page is deleted: drop it without saving, then close its connections.
      noteRevocation("page", pageId);
      registry.drop(pageId);
      forget(pageId);
      const n = closePage(pageId, CLOSE.PAGE_DELETED, actorUserId);
      log.info("collab evict", { pageId, sockets: n });
      return n;
    },
  };

  const internal: InternalServer = createInternalServer(cfg, controls);

  let shutdownPromise: Promise<void> | null = null;

  return {
    hocuspocus,
    registry,
    controls,
    rechecker,

    address() {
      const a = server.address();
      return a && typeof a === "object" ? a : null;
    },

    internalAddress() {
      return internal.address();
    },

    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, cfg.bind, () => {
          server.off("error", reject);
          const a = server.address() as AddressInfo;
          log.info("collab listening", { address: a.address, port: a.port });
          resolve();
        });
      });
      await internal.listen();
      rechecker.start();
    },

    shutdown(flushTimeoutMs = SHUTDOWN_FLUSH_MS) {
      shutdownPromise ??= (async () => {
        // 1. No new connections, no more re-checks.
        closing = true;
        rechecker.stop();
        stopUnverified();
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        // 2. Close the existing ones, so no edit arrives after the final stores
        //    (the tabs keep their Yjs state and resync with the next process).
        hocuspocus.closeConnections();
        for (const ws of wss.clients) {
          ws.close(1001, "server shutting down");
          setTimeout(() => ws.terminate(), 1_000).unref();
        }
        // 3. Store every dirty page now, single-flight, waiting at most flushTimeoutMs.
        await registry.flushAll(flushTimeoutMs);
        const left = registry.dirtyCount();
        if (left > 0) log.error("collab stopped with unsaved pages", { pages: left, bytes: registry.unsavedBytes() });
        for (const pageId of registry.pageIds()) registry.drop(pageId);
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await closed;
        await internal.close();
        log.info("collab stopped");
      })();
      return shutdownPromise;
    },
  };
}

/**
 * Hocuspocus's own closes in P12 terms: its queue/decoding reset (4205) is 4429
 * before authentication (a pre-auth limit) and 4400 after (malformed); its
 * authentication timeout (4408) is 4401.
 */
function mapHocuspocusClose(code: number | undefined, authed: boolean): number | undefined {
  if (code === HP_RESET_CONNECTION) return authed ? CLOSE.MALFORMED : CLOSE.RATE_LIMITED;
  if (code === HP_CONNECTION_TIMEOUT && !authed) return CLOSE.UNAUTHORIZED;
  return code;
}

function refuseUpgrade(socket: Duplex, status: 403 | 404 | 503, reason: string, ip: string): void {
  log.warn("collab upgrade refused", { status, reason, ip });
  const text = http.STATUS_CODES[status] ?? "";
  if (socket.writable) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  (socket as Socket).destroySoon?.();
}

/** A bounds-checked reader for lib0 varUint / varString / varUint8Array. */
class Reader {
  pos = 0;
  constructor(private readonly b: Uint8Array) {}

  varUint(): number | null {
    let n = 0;
    let shift = 0;
    for (;;) {
      if (this.pos >= this.b.length || shift > 28) return null;
      const x = this.b[this.pos++]!;
      n += (x & 0x7f) * 2 ** shift;
      if (x < 0x80) return n;
      shift += 7;
    }
  }

  bytes(max = Number.MAX_SAFE_INTEGER): Uint8Array | null {
    const len = this.varUint();
    if (len === null || len > max || this.pos + len > this.b.length) return null;
    const out = this.b.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
}

/** `sync`: the update is the answer to our question for everything the client has (sync step 2). */
type Head = { name: string; update: Uint8Array | null; sync: boolean };

/**
 * The document name, and for a Sync/SyncReply message carrying a Yjs update
 * (step 2 or update) the update bytes; null when the framing is malformed.
 */
function readHead(bytes: Uint8Array): Head | null {
  const r = new Reader(bytes);
  const nameBytes = r.bytes(MAX_NAME_BYTES);
  if (!nameBytes) return null;
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
  } catch {
    return null;
  }
  const type = r.varUint();
  if (type === null) return null;
  if (type !== 0 && type !== 4) return { name, update: null, sync: false }; // not Sync / SyncReply
  const sub = r.varUint();
  if (sub === null) return null;
  if (sub !== 1 && sub !== 2) return { name, update: null, sync: false }; // step 1: a state vector
  const update = r.bytes();
  return update ? { name, update, sync: sub === 1 } : null;
}

/** The update's structs and delete set; null when it does not decode completely. */
function decode(update: Uint8Array): Decoded | null {
  try {
    return Y.decodeUpdate(update);
  } catch {
    return null;
  }
}

/**
 * A few keystrokes in a small page: no need to watch the time (starting a
 * deadline costs 0.4 ms). In a large page a few bytes can be a lot of work: one
 * deletion takes a whole quote with everything in it along.
 */
function isSmall(update: Uint8Array, { ds }: Decoded, pageBytes: number): boolean {
  let deleted = 0;
  for (const ranges of ds.clients.values()) for (const d of ranges) deleted += d.len;
  return update.byteLength < 256 && deleted < 2_000 && pageBytes < SMALL_PAGE_BYTES;
}

/**
 * Decodes the lib0 varString at the start of `bytes` (varUint byte length, then
 * UTF-8); null when it is malformed or longer than `maxBytes`.
 */
export function readVarString(bytes: Uint8Array, maxBytes: number): string | null {
  const s = new Reader(bytes).bytes(maxBytes);
  if (!s) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(s);
  } catch {
    return null;
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
