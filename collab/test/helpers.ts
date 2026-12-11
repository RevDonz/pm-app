import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { ApiClient } from "../src/api.js";
import { FakeGo } from "./fakeApi.js";
import { loadConfig, type Config } from "../src/config.js";
import { createCollab, type Collab } from "../src/server.js";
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
  deps: { api?: ApiClient; now?: () => number } = {},
): Promise<Running> {
  const api = deps.api ?? new FakeGo();
  const collab = createCollab(cfg, { ...deps, api });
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
