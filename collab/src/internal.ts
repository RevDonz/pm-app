import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { log } from "./log.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The bodies are tiny ({project_id} and the like). */
const MAX_BODY_BYTES = 16 * 1024;

/** What Go may ask of collab (§5.6.4, "Arah Go → collab"). */
export type Controls = {
  /** Re-check the project's connections now (asynchronously). */
  recheck(projectId: string): void;
  /** Close the user's or the session's connections with 4403; returns how many sockets. */
  disconnect(by: { userId: string } | { sessionId: string }): number;
  /** Close every connection of the page with 4410 (reason = actor or ""), drop it unsaved. */
  evict(pageId: string, actorUserId: string): number;
};

export type InternalServer = {
  listen(): Promise<void>;
  close(): Promise<void>;
  address(): AddressInfo | null;
};

/**
 * The internal listener on INTERNAL_BIND:INTERNAL_PORT (never Caddy-routed):
 * `GET /healthz` without auth (no api call), and the Go → collab controls with
 * `Authorization: Bearer <API_TO_COLLAB_SECRET>` (constant-time; else 401).
 * Bodies are never logged.
 */
export function createInternalServer(
  cfg: { internalBind: string; internalPort: number; apiToCollabSecret: Buffer },
  controls: Controls,
): InternalServer {
  const expected = digest(Buffer.from(`Bearer ${cfg.apiToCollabSecret.toString("utf8")}`, "utf8"));

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?", 1)[0];
    if (path === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method_not_allowed" });
      return send(res, 200, { ok: true });
    }
    // Digest comparison: constant time and independent of the header's length.
    const given = digest(Buffer.from(req.headers.authorization ?? "", "utf8"));
    if (!timingSafeEqual(given, expected)) {
      req.resume();
      log.warn("collab internal request unauthorized", { path: knownPath(path) });
      return send(res, 401, { error: "unauthorized" });
    }
    if (path !== "/internal/recheck" && path !== "/internal/disconnect" && path !== "/internal/evict") {
      req.resume();
      return send(res, 404, { error: "not_found" });
    }
    if (req.method !== "POST") {
      req.resume();
      return send(res, 405, { error: "method_not_allowed" });
    }
    readJson(req).then(
      (body) => {
        if (!body) return send(res, 400, { error: "bad_request" });
        switch (path) {
          case "/internal/recheck": {
            if (!isUuid(body.project_id)) return send(res, 400, { error: "bad_request" });
            controls.recheck(body.project_id);
            return send(res, 202, {});
          }
          case "/internal/disconnect": {
            const hasUser = body.user_id !== undefined;
            const hasSession = body.session_id !== undefined;
            if (hasUser === hasSession) return send(res, 400, { error: "bad_request" });
            if (hasUser && isUuid(body.user_id)) return send(res, 200, { closed: controls.disconnect({ userId: body.user_id }) });
            if (hasSession && isUuid(body.session_id)) return send(res, 200, { closed: controls.disconnect({ sessionId: body.session_id }) });
            return send(res, 400, { error: "bad_request" });
          }
          default: {
            const actor = body.actor_user_id ?? "";
            if (!isUuid(body.page_id) || (actor !== "" && !isUuid(actor))) return send(res, 400, { error: "bad_request" });
            return send(res, 200, { closed: controls.evict(body.page_id, actor as string) });
          }
        }
      },
      () => send(res, 400, { error: "bad_request" }),
    );
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  server.on("upgrade", (_req, socket) => socket.destroy()); // no WebSocket here
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;

  let closing: Promise<void> | null = null;
  return {
    listen() {
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.internalPort, cfg.internalBind, () => {
          server.off("error", reject);
          const a = server.address() as AddressInfo;
          log.info("collab internal listening", { address: a.address, port: a.port });
          resolve();
        });
      });
    },
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
    address() {
      const a = server.address();
      return a && typeof a === "object" ? a : null;
    },
  };
}

/** GET `url` (the internal /healthz); true on 200 within `timeoutMs`. */
export async function probeHealth(url: string, timeoutMs = 3_000): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

function digest(b: Buffer): Buffer {
  return createHash("sha256").update(b).digest();
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

function knownPath(path: string | undefined): string {
  return path === "/internal/recheck" || path === "/internal/disconnect" || path === "/internal/evict" ? path : "other";
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
  });
}
