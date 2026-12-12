import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Hocuspocus, type WebSocketLike } from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import * as Y from "yjs";
import type { ApiClient, LoadResult } from "./api.js";
import { filterAwareness } from "./awareness.js";
import { clientIp } from "./clientip.js";
import type { Config } from "./config.js";
import { createInternalServer, type Controls, type InternalServer } from "./internal.js";
import { JtiCache } from "./jti.js";
import { CLOSE, DEFAULT_LIMITS, MAX_MESSAGE_BYTES, WindowCounter, type Limits } from "./limits.js";
import { log } from "./log.js";
import { Rechecker, type Triple } from "./recheck.js";
import { DocRegistry } from "./registry.js";
import { DB_ORIGIN, DocSaver } from "./saver.js";
import { encodeStateless } from "./stateless.js";
import { TokenError, verifyToken } from "./token.js";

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
};

/** Per-socket state: admission, budgets, identity. */
type Sock = {
  ws: WebSocket;
  ip: string;
  /** Hocuspocus's id of this socket, known after the first authentication. */
  socketId: string | null;
  /** At least one document authenticated on this socket. */
  authed: boolean;
  userId: string | null;
  sessionId: string | null;
  preMessages: number;
  preBytes: number;
  preTimer: NodeJS.Timeout | null;
  messages: WindowCounter;
  bytes: WindowCounter;
  awareness: WindowCounter;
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
  const jti = new JtiCache();
  const registry = new DocRegistry();
  const sockByRequest = new WeakMap<Request, Sock>();
  const sockBySocketId = new Map<string, Sock>();
  const socks = new Set<Sock>();
  const preauthByIp = new Map<string, number>();
  const socksByUser = new Map<string, Set<Sock>>();
  // Estimated encoded state size per loaded page, for the pre-apply size gate.
  const docBytes = new Map<string, number>();
  // Documents Hocuspocus is unloading, kept from beforeUnloadDocument to afterUnloadDocument.
  const unloading = new Map<string, Y.Doc>();

  const docName = (pageId: string) => `page:${pageId}`;
  const pageIdOf = (documentName: string) => documentName.slice("page:".length);

  function closeSock(sock: Sock, code: number, reason: string): void {
    if (sock.closed) return;
    sock.ws.close(code, reason);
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
        docBytes.delete(pageId);
        closePage(pageId, code, reason);
      },
      onIdle: () => registry.dropIfClean(pageId),
    });
  }

  /** Refuses the connection: the reason reaches the provider (P12), then the socket closes with the code. */
  function refuse(sock: Sock | undefined, code: number, why: string): never {
    log.warn("collab connection refused", { code, reason: why, ip: sock?.ip ?? "" });
    if (sock) setImmediate(() => closeSock(sock, code, ""));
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
      if (!sock || sock.closed) throw { reason: AUTH_REFUSED_REASON };
      // One socket carries one user and one session.
      if ((sock.userId && sock.userId !== claims.uid) || (sock.sessionId && sock.sessionId !== claims.sid)) {
        refuse(sock, CLOSE.UNAUTHORIZED, "identity_changed");
      }
      // G77: at most 10 connections per user.
      if (!sock.authed && (socksByUser.get(claims.uid)?.size ?? 0) >= lim.maxConnPerUser) {
        refuse(sock, CLOSE.RATE_LIMITED, "per_user");
      }
      // G77 global gate: documents in memory (retained ones included), unsaved
      // budget, heap. Joining a document already in memory adds no document.
      const inMemory =
        hocuspocus.documents.has(documentName) || hocuspocus.loadingDocuments.has(documentName) || registry.get(claims.pid) !== undefined;
      if (!inMemory && registry.size + hocuspocus.loadingDocuments.size >= lim.maxDocs) refuse(sock, CLOSE.BUSY, "max_docs");
      if (registry.budgetBytes() > lim.maxUnsavedBytes) refuse(sock, CLOSE.BUSY, "max_unsaved");
      if (heapUsed() > lim.maxHeapUsedBytes) refuse(sock, CLOSE.BUSY, "max_heap");

      if (!sock.authed) {
        sock.authed = true;
        if (sock.preTimer) clearTimeout(sock.preTimer);
        releasePreauth(sock.ip);
        let set = socksByUser.get(claims.uid);
        if (!set) socksByUser.set(claims.uid, (set = new Set()));
        set.add(sock);
      }
      sock.userId = claims.uid;
      sock.sessionId = claims.sid;
      sock.socketId = socketId;
      sockBySocketId.set(socketId, sock);
      // Read mode: Hocuspocus answers every update with "not applied".
      if (claims.m === "r") connectionConfig.readOnly = true;
      const context: CollabContext = {
        userId: claims.uid,
        sessionId: claims.sid,
        projectId: claims.prj,
        pageId: claims.pid,
        mode: claims.m === "w" ? "write" : "read",
      };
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
            try {
              Y.applyUpdate(document, res.state, DB_ORIGIN);
            } catch {
              log.error("collab stored state not applicable", { pageId });
              throw { reason: BUSY_REASON };
            }
          }
          break;
      }
      let saver = registry.takeOver(pageId, document);
      if (!saver) {
        // Dropped during the load, i.e. stored: DB state (CRDT merge, idempotent),
        // possibly newer than what the load returned.
        if (retained) Y.applyUpdate(document, Y.encodeStateAsUpdate(retained), DB_ORIGIN);
        saver = newSaver(pageId, document);
      }
      // max: an in-flight store of the retained saver may have landed already.
      if (res.kind === "ok") saver.baseRev = Math.max(saver.baseRev, res.contentRev);
      registry.track(pageId, saver, context.projectId);
      docBytes.set(pageId, Y.encodeStateAsUpdate(document).byteLength);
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

    /** A connection attached: if Hocuspocus aborted an unload of this document, forget its stash. */
    async connected({ documentName }) {
      unloading.delete(documentName);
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
      docBytes.delete(pageId);
      const saver = registry.get(pageId);
      if (!saver || registry.retainedDoc(pageId)) return;
      if (saver.dirty) registry.retain(pageId, doc ?? saver.document, saver);
      else registry.drop(pageId);
    },
  });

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

  function releasePreauth(ip: string): void {
    const n = (preauthByIp.get(ip) ?? 1) - 1;
    if (n <= 0) preauthByIp.delete(ip);
    else preauthByIp.set(ip, n);
  }

  function attach(ws: WebSocket, req: http.IncomingMessage, ip: string): void {
    ws.on("error", (err: Error) => log.warn("collab socket error", { error: err, ip }));
    // G77: per process (every socket counts, pre-auth ones too), then per IP before auth.
    if (wss.clients.size > lim.maxConnPerProcess) {
      log.warn("collab connection refused", { code: CLOSE.BUSY, reason: "per_process", ip });
      ws.close(CLOSE.BUSY, "");
      return;
    }
    if ((preauthByIp.get(ip) ?? 0) >= lim.preauthPerIp) {
      log.warn("collab connection refused", { code: CLOSE.RATE_LIMITED, reason: "preauth_per_ip", ip });
      ws.close(CLOSE.RATE_LIMITED, "");
      return;
    }
    preauthByIp.set(ip, (preauthByIp.get(ip) ?? 0) + 1);

    const sock: Sock = {
      ws,
      ip,
      socketId: null,
      authed: false,
      userId: null,
      sessionId: null,
      preMessages: 0,
      preBytes: 0,
      preTimer: null,
      messages: new WindowCounter(1_000, lim.maxMsgPerSec),
      bytes: new WindowCounter(60_000, lim.maxBytesPerMin),
      awareness: new WindowCounter(1_000, lim.awarenessPerSec),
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
      close: (code?: number, reason?: string) => ws.close(mapHocuspocusClose(code, sock.authed), reason),
      get readyState() {
        return ws.readyState;
      },
    };
    const conn = hocuspocus.handleConnection(like, request, {} as CollabContext);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (sock.closed) return;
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
      if (head.update) {
        if (!decodes(head.update)) {
          log.warn("collab message refused", { reason: "malformed_update", ip });
          return closeSock(sock, CLOSE.MALFORMED, "malformed update");
        }
        if (!admitUpdate(sock, head.name, head.update)) return;
      }
      conn.handleMessage(bytes);
    });
    ws.on("pong", () => conn.touch());
    ws.on("close", (code: number, reason: Buffer) => {
      sock.closed = true;
      socks.delete(sock);
      if (sock.preTimer) clearTimeout(sock.preTimer);
      if (!sock.authed) releasePreauth(ip);
      else if (sock.userId) {
        const set = socksByUser.get(sock.userId);
        set?.delete(sock);
        if (set && set.size === 0) socksByUser.delete(sock.userId);
      }
      if (sock.socketId) sockBySocketId.delete(sock.socketId);
      conn.handleClose({ code, reason: reason.toString("utf8") });
    });
  }

  /**
   * G22 pre-apply gate: an update that would take the document past 2 MiB is not
   * applied; the document is marked full (every later update from any connection
   * is refused) and its connections get `page_full`. Read-only connections are
   * left to Hocuspocus (it never applies their updates), so they cannot fill a page.
   */
  function admitUpdate(sock: Sock, name: string, update: Uint8Array): boolean {
    const doc = hocuspocus.documents.get(name);
    const pageId = pageIdOf(name);
    const saver = registry.get(pageId);
    // Not loaded yet: Hocuspocus queues it (≤ 8 messages / 64 KiB) until the load.
    if (!doc || !saver) return true;
    const own = doc.getConnections().find((c) => c.socketId === sock.socketId);
    if (!own || own.readOnly) return true;
    if (saver.full) {
      own.sendStateless(PAGE_FULL);
      return false;
    }
    let size = docBytes.get(pageId) ?? 0;
    if (size + update.byteLength > lim.maxDocStateBytes) {
      // The estimate only grows; measure before refusing.
      const current = Y.encodeStateAsUpdate(doc);
      size = current.byteLength;
      if (size + update.byteLength > lim.maxDocStateBytes && Y.mergeUpdates([current, update]).byteLength > lim.maxDocStateBytes) {
        saver.markFull();
        docBytes.set(pageId, size);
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
          await rechecker.runOnce(projectId);
        } while (state.again);
      } finally {
        projectRechecks.delete(projectId);
      }
    })();
  }

  const controls: Controls = {
    recheck: recheckProject,
    disconnect(by) {
      let n = 0;
      for (const s of socks) {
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
      registry.drop(pageId);
      docBytes.delete(pageId);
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

/**
 * The document name, and for a Sync/SyncReply message carrying a Yjs update
 * (step 2 or update) the update bytes; null when the framing is malformed.
 */
function readHead(bytes: Uint8Array): { name: string; update: Uint8Array | null } | null {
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
  if (type !== 0 && type !== 4) return { name, update: null }; // not Sync / SyncReply
  const sub = r.varUint();
  if (sub === null) return null;
  if (sub !== 1 && sub !== 2) return { name, update: null }; // step 1: a state vector
  const update = r.bytes();
  return update ? { name, update } : null;
}

/** True when the update decodes completely (structs and delete set). */
function decodes(update: Uint8Array): boolean {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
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
