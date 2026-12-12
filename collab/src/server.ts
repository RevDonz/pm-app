import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Hocuspocus, type WebSocketLike } from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import * as Y from "yjs";
import type { ApiClient, LoadResult } from "./api.js";
import { clientIp } from "./clientip.js";
import type { Config } from "./config.js";
import { JtiCache } from "./jti.js";
import { log } from "./log.js";
import { DocRegistry } from "./registry.js";
import { DB_ORIGIN, DocSaver } from "./saver.js";
import { encodeStateless } from "./stateless.js";
import { TokenError, verifyToken } from "./token.js";

/** The only WebSocket path (Caddy routes `/collab*` here unchanged). */
export const WS_PATH = "/collab";
/**
 * P12: Hocuspocus reports an authentication failure only as a reason string,
 * so the reason is the decimal close code.
 */
export const AUTH_REFUSED_REASON = "4401";
/** P12: `ws` maxPayload; a larger frame closes 1009. (T16 moves the limits into limits.ts.) */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** P12: malformed message. */
export const CLOSE_MALFORMED = 4400;
/**
 * P12 refusals of a load, reported (like 4401) as the reason of Hocuspocus's
 * authentication failure: 4404 load refused (403/404), 4410 page deleted, 4503
 * api unreachable (nothing retained to serve from).
 */
export const LOAD_REFUSED_REASON = "4404";
export const PAGE_DELETED_REASON = "4410";
export const BUSY_REASON = "4503";
/** SIGTERM: how long the shutdown waits for Go to answer the final stores. */
export const SHUTDOWN_FLUSH_MS = 20_000;
/**
 * The only document names collab serves. The provider's `sessionAwareness`
 * (name + "\0" + session id) is off by default and must stay off in the web.
 */
const DOCUMENT_NAME = /^page:[0-9a-f-]{36}$/;
const MAX_NAME_BYTES = 64;

/** The connection context set by onAuthenticate. */
export type CollabContext = {
  userId: string;
  sessionId: string;
  projectId: string;
  pageId: string;
  mode: "write" | "read";
};

export type Collab = {
  /** Starts the WebSocket listener on `cfg.port`. */
  listen(): Promise<void>;
  /**
   * Stops accepting upgrades, closes every connection, stores every dirty page
   * without debounce (waiting at most `flushTimeoutMs`, default 20 s), stops the
   * listener. Idempotent.
   */
  shutdown(flushTimeoutMs?: number): Promise<void>;
  /** The bound WebSocket address (null before listen). */
  address(): AddressInfo | null;
  readonly hocuspocus: Hocuspocus<CollabContext>;
  readonly registry: DocRegistry;
};

export type CollabDeps = {
  api: ApiClient;
  /** Clock for token checks (ms); Date.now by default. */
  now?: () => number;
  /** Retry sleep of the savers (tests); setTimeout by default. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Embeds Hocuspocus behind our own http.Server and a `ws` server in noServer mode
 * (P13), so the path and Origin checks run before Hocuspocus sees a byte: an
 * upgrade on another path is 404 and a foreign or missing Origin is 403, both as
 * plain HTTP responses, never a WebSocket.
 */
export function createCollab(cfg: Config, deps: CollabDeps): Collab {
  const now = deps.now ?? Date.now;
  const jti = new JtiCache();
  // The client IP of each connection, by the Request object Hocuspocus passes to hooks.
  const ipByRequest = new WeakMap<Request, string>();
  // The socket of each request / Hocuspocus socket id, to close with a code (4410).
  const wsByRequest = new WeakMap<Request, WebSocket>();
  const wsBySocketId = new Map<string, WebSocket>();
  const registry = new DocRegistry();
  // Documents Hocuspocus is unloading, kept from beforeUnloadDocument to afterUnloadDocument.
  const unloading = new Map<string, Y.Doc>();

  const docName = (pageId: string) => `page:${pageId}`;
  const pageIdOf = (documentName: string) => documentName.slice("page:".length);

  /** Closes every connection of the page's document with a WebSocket close code. */
  function closePage(pageId: string, code: number, reason: string): void {
    const doc = hocuspocus.documents.get(docName(pageId));
    for (const conn of doc?.getConnections() ?? []) wsBySocketId.get(conn.socketId)?.close(code, reason);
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
        closePage(pageId, code, reason);
      },
      onIdle: () => registry.dropIfClean(pageId),
    });
  }

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: "pm-app-collab",
    quiet: true,
    // G21: onStoreDocument only marks the document dirty (T15); spec values.
    debounce: 2_000,
    maxDebounce: 10_000,
    // G77 pre-authentication limits that Hocuspocus enforces itself (T16 adds the
    // per-IP, per-user and per-process limits and the close codes).
    authenticationTimeout: 5_000,
    maxUnauthenticatedQueueSize: 64 * 1024,
    maxUnauthenticatedQueueMessages: 8,
    maxPendingDocuments: 2,

    async onAuthenticate({ token, documentName, connectionConfig, request, socketId }) {
      let claims;
      try {
        claims = verifyToken(token, cfg.collabTokenSecret, documentName, now(), jti);
      } catch (e) {
        log.warn("collab token refused", {
          code: e instanceof TokenError ? e.code : "bad_format",
          ip: ipByRequest.get(request) ?? "",
        });
        // No `message`: Hocuspocus prints errors that have one.
        throw { reason: AUTH_REFUSED_REASON };
      }
      // Read mode: Hocuspocus answers every update with "not applied".
      if (claims.m === "r") connectionConfig.readOnly = true;
      const ws = wsByRequest.get(request);
      if (ws && !wsBySocketId.has(socketId)) {
        wsBySocketId.set(socketId, ws);
        ws.once("close", () => wsBySocketId.delete(socketId));
      }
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
    },

    /** G21: the debounce (2 s, at most 10 s) only requests a store. */
    async onStoreDocument({ documentName }) {
      registry.get(pageIdOf(documentName))?.markDirty();
    },

    /** Attribution: only changes that came from a connection (never DB merges). */
    async onChange({ documentName, connection, context }) {
      if (connection && context?.userId) registry.get(pageIdOf(documentName))?.noteEditor(context.userId);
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
     * Unsaved: the registry keeps a copy and the saver keeps going (P15).
     */
    async afterUnloadDocument({ documentName }) {
      const doc = unloading.get(documentName);
      unloading.delete(documentName);
      const pageId = pageIdOf(documentName);
      const saver = registry.get(pageId);
      if (!saver || registry.retainedDoc(pageId)) return;
      if (doc && saver.dirty) registry.retain(pageId, doc, saver);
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
    if (path !== WS_PATH) return refuse(socket, 404, "path", ip);
    if (req.headers.origin !== cfg.baseUrl) return refuse(socket, 403, "origin", ip);
    if (closing) return refuse(socket, 503, "shutting_down", ip);
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, req, ip));
  });

  function attach(ws: WebSocket, req: http.IncomingMessage, ip: string): void {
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
    ipByRequest.set(request, ip);
    wsByRequest.set(request, ws);

    const conn = hocuspocus.handleConnection(ws as unknown as WebSocketLike, request, {} as CollabContext);
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        ws.close(1003, "binary only");
        return;
      }
      const bytes = toBytes(data);
      // Every Hocuspocus message starts with the document name, which Hocuspocus
      // prints in some warnings: anything but "page:<uuid>" is closed here, before
      // it can reach a hook or a log line (no log injection, no odd names).
      if (!DOCUMENT_NAME.test(readVarString(bytes, MAX_NAME_BYTES) ?? "")) {
        log.warn("collab message refused", { reason: "document_name", ip });
        ws.close(CLOSE_MALFORMED, "malformed message");
        return;
      }
      conn.handleMessage(bytes);
    });
    ws.on("pong", () => conn.touch());
    ws.on("close", (code: number, reason: Buffer) => conn.handleClose({ code, reason: reason.toString("utf8") }));
    ws.on("error", (err: Error) => log.warn("collab socket error", { error: err, ip }));
  }

  let shutdownPromise: Promise<void> | null = null;
  const hocuspocusPages = () => [...hocuspocus.documents.keys()].map(pageIdOf);
  const retainedPages = () => registry.pageIds();

  return {
    hocuspocus,
    registry,

    address() {
      const a = server.address();
      return a && typeof a === "object" ? a : null;
    },

    listen() {
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, cfg.bind, () => {
          server.off("error", reject);
          const a = server.address() as AddressInfo;
          log.info("collab listening", { address: a.address, port: a.port });
          resolve();
        });
      });
    },

    shutdown(flushTimeoutMs = SHUTDOWN_FLUSH_MS) {
      shutdownPromise ??= (async () => {
        // 1. No new connections.
        closing = true;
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
        for (const pageId of [...hocuspocusPages(), ...retainedPages()]) registry.drop(pageId);
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await closed;
        log.info("collab stopped");
      })();
      return shutdownPromise;
    },
  };
}

function refuse(socket: Duplex, status: 403 | 404 | 503, reason: string, ip: string): void {
  log.warn("collab upgrade refused", { status, reason, ip });
  const text = http.STATUS_CODES[status] ?? "";
  if (socket.writable) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  (socket as Socket).destroySoon?.();
}

/**
 * Decodes the lib0 varString at the start of `bytes` (varUint byte length, then
 * UTF-8); null when it is malformed or longer than `maxBytes`.
 */
export function readVarString(bytes: Uint8Array, maxBytes: number): string | null {
  let len = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    if (i >= bytes.length || shift > 28) return null;
    const b = bytes[i++]!;
    len += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) break;
    shift += 7;
  }
  if (len > maxBytes || i + len > bytes.length) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(i, i + len));
  } catch {
    return null;
  }
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
