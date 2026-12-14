import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test } from "vitest";
import { SHUTDOWN_FLUSH_MS, handleSignals } from "../src/signals.js";
import { BASE_URL, connectProvider, makeToken, pageClaims, startCollab, waitFor, type TestProvider } from "./helpers.js";
import WebSocket from "ws";
import { pageText, textIn } from "./ydoc.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function wsAttempt(url: string): Promise<"open" | "error" | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { origin: BASE_URL });
    ws.on("open", () => {
      ws.close();
      resolve("open");
    });
    ws.on("unexpected-response", (_q, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("error", () => resolve("error"));
  });
}

describe("shutdown", () => {
  test("SIGTERM: stops accepting, stores every dirty document without debounce, waits at most 20 s, exits 0", async () => {
    expect(SHUTDOWN_FLUSH_MS).toBe(20_000);
    const r = await startCollab();
    const pages = [pageClaims(r.go, Date.now()), pageClaims(r.go, Date.now())];
    const providers: TestProvider[] = pages.map((c) => {
      const p = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
      cleanups.push(() => p.destroy());
      return p;
    });
    for (const p of providers) expect(await p.outcome).toBe("synced");
    providers.forEach((p, i) => textIn(p.doc).insert(0, `doc ${i} typed just now`));
    await waitFor(() => pages.every((c, i) => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`))?.length === `doc ${i} typed just now`.length));
    expect(r.go.stores).toHaveLength(0); // the 2 s debounce has not fired

    const proc = new EventEmitter();
    const exits: number[] = [];
    let exited!: () => void;
    const exitedP = new Promise<void>((res) => (exited = res));
    handleSignals(r.collab, { on: (sig, fn) => proc.on(sig, fn), exit: (code) => (exits.push(code), exited()) });
    const started = Date.now();
    proc.emit("SIGTERM");
    proc.emit("SIGTERM"); // a second signal does not start a second shutdown
    expect(await wsAttempt(r.url)).not.toBe("open"); // no new connections
    await exitedP;
    expect(Date.now() - started).toBeLessThan(2_000); // well before the debounce would have fired
    expect(exits).toEqual([0]);
    pages.forEach((c, i) => expect(r.go.text(c.pid)).toBe(`doc ${i} typed just now`));
    expect(r.go.maxInFlight).toBeLessThanOrEqual(2); // one per document
    expect(r.go.violations).toEqual([]);
  });

  test("SIGTERM with the api hanging exits 0 after the flush timeout, not before", async () => {
    const r = await startCollab();
    const c = pageClaims(r.go, Date.now());
    const p = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
    cleanups.push(() => p.destroy());
    expect(await p.outcome).toBe("synced");
    r.go.hold(); // every store hangs
    textIn(p.doc).insert(0, "stuck");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`)) === "stuck");
    const proc = new EventEmitter();
    const exits: Array<[number, number]> = [];
    const started = Date.now();
    let exited!: () => void;
    const exitedP = new Promise<void>((res) => (exited = res));
    handleSignals(r.collab, {
      on: (sig, fn) => proc.on(sig, fn),
      exit: (code) => (exits.push([code, Date.now() - started]), exited()),
      flushTimeoutMs: 400,
    });
    proc.emit("SIGINT");
    await exitedP;
    expect(exits[0]![0]).toBe(0);
    expect(exits[0]![1]).toBeGreaterThanOrEqual(390);
    expect(exits[0]![1]).toBeLessThan(2_000);
    expect(r.go.stores.length).toBeGreaterThanOrEqual(1); // it tried, without waiting for the debounce
  });
});
