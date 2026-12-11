import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { ApiClient } from "../src/api.js";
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

/** An ApiClient that is never expected to be called in these tests. */
export function unusedApi(): ApiClient {
  const fail = () => Promise.reject(new Error("api not expected in this test"));
  return { load: fail, store: fail, check: fail };
}

export type Running = { collab: Collab; port: number; url: string; cfg: Config };

export async function startCollab(
  cfg: Config = testConfig(),
  deps: Partial<Parameters<typeof createCollab>[1]> = {},
): Promise<Running> {
  const collab = createCollab(cfg, { api: unusedApi(), ...deps });
  await collab.listen();
  const port = (collab.address() as AddressInfo).port;
  return { collab, port, url: `ws://127.0.0.1:${port}/collab`, cfg };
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
  let settle!: (v: "synced" | { failed: string }) => void;
  const outcome = new Promise<"synced" | { failed: string }>((r) => (settle = r));
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: o.name,
    document: doc,
    token: o.token,
    onSynced: () => settle("synced"),
    onAuthenticationFailed: ({ reason }) => settle({ failed: reason }),
  });
  provider.attach();
  return {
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
