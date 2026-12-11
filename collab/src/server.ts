import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Hocuspocus, type WebSocketLike } from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ApiClient } from "./api.js";
import { clientIp } from "./clientip.js";
import type { Config } from "./config.js";
import { JtiCache } from "./jti.js";
import { log } from "./log.js";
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
  /** Stops accepting upgrades, closes every connection, stops the listener. Idempotent. */
  shutdown(): Promise<void>;
  /** The bound WebSocket address (null before listen). */
  address(): AddressInfo | null;
  readonly hocuspocus: Hocuspocus<CollabContext>;
};

export type CollabDeps = {
  api: ApiClient;
  /** Clock for token checks (ms); Date.now by default. */
  now?: () => number;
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

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: "pm-app-collab",
    quiet: true,
    // G21: onStoreDocument only marks the document dirty (T15); spec values.
    debounce: 2_000,
    maxDebounce: 10_000,

    async onAuthenticate({ token, documentName, connectionConfig, request }) {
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
      const context: CollabContext = {
        userId: claims.uid,
        sessionId: claims.sid,
        projectId: claims.prj,
        pageId: claims.pid,
        mode: claims.m === "w" ? "write" : "read",
      };
      return context;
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

    const conn = hocuspocus.handleConnection(ws as unknown as WebSocketLike, request, {} as CollabContext);
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        ws.close(1003, "binary only");
        return;
      }
      conn.handleMessage(toBytes(data));
    });
    ws.on("pong", () => conn.touch());
    ws.on("close", (code: number, reason: Buffer) => conn.handleClose({ code, reason: reason.toString("utf8") }));
    ws.on("error", (err: Error) => log.warn("collab socket error", { error: err, ip }));
  }

  let shutdownPromise: Promise<void> | null = null;

  return {
    hocuspocus,

    address() {
      const a = server.address();
      return a && typeof a === "object" ? a : null;
    },

    listen() {
      // In dev every port is loopback (INTERNAL_BIND=127.0.0.1); in production the
      // WebSocket port must be reachable by Caddy on collab_edge, so all interfaces
      // of the container (the internal port stays on INTERNAL_BIND).
      const host = isLoopback(cfg.internalBind) ? cfg.internalBind : undefined;
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, host, () => {
          server.off("error", reject);
          const a = server.address() as AddressInfo;
          log.info("collab listening", { address: a.address, port: a.port });
          resolve();
        });
      });
    },

    shutdown() {
      shutdownPromise ??= (async () => {
        closing = true;
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        hocuspocus.closeConnections();
        for (const ws of wss.clients) {
          ws.close(1001, "server shutting down");
          setTimeout(() => ws.terminate(), 1_000).unref();
        }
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

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function isLoopback(ip: string): boolean {
  return ip.startsWith("127.") || ip === "::1";
}
