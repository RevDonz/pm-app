import { createHmac, randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { ApiClient } from "../src/api.js";
import { FakeGo } from "./fakeApi.js";
import { loadConfig, type Config } from "../src/config.js";
import { createCollab, type Collab, type CollabDeps } from "../src/server.js";
import { setLogSink } from "../src/log.js";

export const BASE_URL = "http://localhost:8780";

// Tests stay quiet; captureLogs() installs its own sink where a test reads the log.
setLogSink(() => {});

/** A random secret of 48 base64url characters (36 bytes): never an example value. */
export function randomSecret(): string {
  return randomBytes(36).toString("base64url");
}

/** A complete, valid collab environment; `overrides` set or (with undefined) remove a key. */
export function testEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    PORT: "8783",
    INTERNAL_PORT: "8784",
    INTERNAL_BIND: "127.0.0.1",
    API_INTERNAL_URL: "http://127.0.0.1:8790",
    COLLAB_TOKEN_SECRET: randomSecret(),
    COLLAB_TO_API_SECRET: randomSecret(),
    API_TO_COLLAB_SECRET: randomSecret(),
    BASE_URL,
    ...overrides,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env as NodeJS.ProcessEnv;
}

/** A Config for an in-process server on random loopback ports. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig(testEnv()), port: 0, internalPort: 0, ...overrides };
}

export type TestClaims = {
  pid: string;
  prj: string;
  uid: string;
  sid: string;
  m: "w" | "r";
  exp: number;
  jti: string;
};

export function claims(nowMs: number, overrides: Partial<TestClaims> = {}): TestClaims {
  return {
    pid: randomUUID(),
    prj: randomUUID(),
    uid: randomUUID(),
    sid: randomUUID(),
    m: "w",
    exp: Math.floor(nowMs / 1000) + 60,
    jti: randomBytes(16).toString("base64url"),
    ...overrides,
  };
}

/**
 * Builds a token exactly like the Go side (P7): "v1." + base64url(JSON) + "." +
 * base64url(HMAC-SHA256(secret, "v1." + payload)), base64url without padding.
 */
export function makeToken(c: object, secret: Buffer | string): string {
  const signing = `v1.${Buffer.from(JSON.stringify(c), "utf8").toString("base64url")}`;
  const mac = createHmac("sha256", secret).update(signing, "ascii").digest("base64url");
  return `${signing}.${mac}`;
}

export type Running = { collab: Collab; port: number; url: string; cfg: Config; go: FakeGo };

/** Starts collab on random ports; the api is a FakeGo unless `deps.api` is given. */
export async function startCollab(
  cfg: Config = testConfig(),
  deps: Partial<CollabDeps> = {},
): Promise<Running> {
  const api = deps.api ?? new FakeGo();
  // Tests open many sockets from 127.0.0.1 at once; the per-IP pre-auth cap (5)
  // is tested on its own with the real value.
  const collab = createCollab(cfg, { ...deps, api, limits: { preauthPerIp: 1_000, ...deps.limits } });
  await collab.listen();
  const port = (collab.address() as AddressInfo).port;
  const go = api instanceof FakeGo ? api : new FakeGo();
  return { collab, port, url: `ws://127.0.0.1:${port}/collab`, cfg, go };
}

/** Claims for a page that exists in `go` (created with the claims' pid and prj). */
export function pageClaims(go: FakeGo, nowMs: number, overrides: Partial<TestClaims> = {}): TestClaims {
  const c = claims(nowMs, overrides);
  if (!go.pages.has(c.pid)) go.addPage({ pageId: c.pid, projectId: c.prj });
  return c;
}

/** A `ws` client class that sends the given Origin, for HocuspocusProvider in Node. */
export function wsWithOrigin(origin: string): typeof WebSocket {
  return class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { origin });
      // Destroying a provider while it reconnects aborts the handshake; `ws` then
      // emits an error after the provider has removed its own listeners.
      this.on("error", () => {});
    }
  } as unknown as typeof WebSocket;
}

export type TestProvider = {
  /** Stateless payloads received (JSON strings). */
  stateless: string[];
  /** Close codes seen by the provider's socket. */
  closeCodes: number[];
  provider: HocuspocusProvider;
  socket: HocuspocusProviderWebsocket;
  doc: Y.Doc;
  /** Resolves with "synced" or with the authentication failure reason. */
  outcome: Promise<"synced" | { failed: string }>;
  destroy(): void;
};

export function connectProvider(o: {
  url: string;
  name: string;
  token: string;
  origin?: string;
}): TestProvider {
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({
    url: o.url,
    WebSocketPolyfill: wsWithOrigin(o.origin ?? BASE_URL),
    maxAttempts: 1,
  });
  const stateless: string[] = [];
  const closeCodes: number[] = [];
  socket.on("close", ({ event }: { event: { code: number } }) => closeCodes.push(event.code));
  let settle!: (v: "synced" | { failed: string }) => void;
  const outcome = new Promise<"synced" | { failed: string }>((r) => (settle = r));
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: o.name,
    document: doc,
    token: o.token,
    onSynced: () => settle("synced"),
    onAuthenticationFailed: ({ reason }) => settle({ failed: reason }),
    onStateless: ({ payload }) => stateless.push(payload),
  });
  provider.attach();
  return {
    stateless,
    closeCodes,
    provider,
    socket,
    doc,
    outcome,
    destroy() {
      provider.destroy();
      socket.destroy();
    },
  };
}

/** Collects every JSON log line written while active. */
export function captureLogs(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const prev = setLogSink((line) => lines.push(line));
  return { lines, restore: () => setLogSink(prev) };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Polls `fn` until it returns true or `timeoutMs` passes. */
export async function waitFor(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > end) throw new Error("waitFor: timed out");
    await sleep(10);
  }
}

// ---- Raw protocol clients (for limit tests that a provider would not trigger) ----

export function varUint(n: number): number[] {
  const out: number[] = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n = Math.floor(n / 128);
  } while (n > 0);
  return out;
}

export function varBytes(b: Uint8Array | number[]): number[] {
  return [...varUint(b.length), ...b];
}

/** A Hocuspocus frame: varString(name), varUint(type), then `rest`. */
export function frame(name: string, type: number, rest: Uint8Array | number[] = []): Buffer {
  return Buffer.from([...varBytes(Buffer.from(name, "utf8")), ...varUint(type), ...rest]);
}

/** Auth (2) / Token (0) / varString(token). */
export function authFrame(name: string, token: string): Buffer {
  return frame(name, 2, [0, ...varBytes(Buffer.from(token, "utf8"))]);
}

/** Sync (0) / Update (2) / varUint8Array(update). */
export function updateFrame(name: string, update: Uint8Array): Buffer {
  return frame(name, 0, [2, ...varBytes(update)]);
}

export type RawClient = {
  ws: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
  received: Buffer[];
  send(b: Buffer): void;
};

/** A raw `ws` client with the right Origin (or the given one). Resolves once open (or closed). */
export function rawClient(url: string, origin = BASE_URL, headers: Record<string, string> = {}): Promise<RawClient> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { origin, headers });
    const received: Buffer[] = [];
    const closed = new Promise<{ code: number; reason: string }>((r) =>
      ws.on("close", (code, reason) => r({ code, reason: reason.toString() })),
    );
    const client: RawClient = { ws, closed, received, send: (b) => ws.send(b) };
    ws.on("message", (d) => received.push(Buffer.from(d as Buffer)));
    ws.on("error", () => {});
    ws.on("open", () => resolve(client));
    ws.on("unexpected-response", () => resolve(client));
    closed.then(() => resolve(client));
  });
}

/** A raw client authenticated on `page:<pid>` (waits for the server's first answer). */
export async function authedRaw(url: string, c: TestClaims, secret: Buffer): Promise<RawClient> {
  const client = await rawClient(url);
  client.send(authFrame(`page:${c.pid}`, makeToken(c, secret)));
  const end = Date.now() + 3_000;
  while (client.received.length === 0 && Date.now() < end) await sleep(5);
  return client;
}

/**
 * A WebSocket client at the TCP level that never answers a close frame (a
 * misbehaving client). `ended` resolves with the time the server cut the TCP
 * connection; `send` writes a masked binary frame.
 */
export async function ignoringSocket(
  port: number,
  origin = BASE_URL,
): Promise<{ socket: net.Socket; received: Buffer; ended: Promise<number>; send(payload: Buffer): void }> {
  const socket = net.connect(port, "127.0.0.1");
  const ended = new Promise<number>((r) => socket.on("close", () => r(Date.now())));
  socket.on("error", () => {});
  const state = { received: Buffer.alloc(0) };
  socket.on("data", (d: Buffer) => (state.received = Buffer.concat([state.received, d])));
  await new Promise<void>((r) => socket.once("connect", () => r()));
  socket.write(
    [
      "GET /collab HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      `Origin: ${origin}`,
      "",
      "",
    ].join("\r\n"),
  );
  const end = Date.now() + 3_000;
  while (!state.received.toString("latin1").includes("\r\n\r\n") && Date.now() < end) await sleep(5);
  return {
    socket,
    get received() {
      return state.received;
    },
    ended,
    send(payload: Buffer) {
      const mask = randomBytes(4);
      const len = payload.length;
      const head =
        len < 126
          ? Buffer.from([0x82, 0x80 | len])
          : len < 65_536
            ? Buffer.from([0x82, 0x80 | 126, len >> 8, len & 0xff])
            : Buffer.concat([Buffer.from([0x82, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
      const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
      socket.write(Buffer.concat([head, mask, body]));
    },
  };
}
