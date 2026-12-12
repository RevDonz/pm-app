import v8 from "node:v8";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { rateKey } from "../src/clientip.js";
import { DEFAULT_LIMITS, HEAP_GATE_RATIO, heapGateBytes } from "../src/limits.js";
import { createCollab } from "../src/server.js";
import { FakeGo } from "./fakeApi.js";
import {
  BASE_URL,
  authFrame,
  authedRaw,
  claims,
  connectProvider,
  frame,
  ignoringSocket,
  makeToken,
  pageClaims,
  rawClient,
  sleep,
  startCollab,
  testConfig,
  updateFrame,
  waitFor,
  type RawClient,
  type Running,
  type TestClaims,
  type TestProvider,
} from "./helpers.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function running(...args: Parameters<typeof startCollab>): Promise<Running> {
  const r = await startCollab(...args);
  cleanups.push(() => r.collab.shutdown(0));
  return r;
}

function open(r: Running, c: TestClaims): TestProvider {
  const p = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
  cleanups.push(() => p.destroy());
  return p;
}

async function raw(r: Running, headers: Record<string, string> = {}): Promise<RawClient> {
  const c = await rawClient(r.url, BASE_URL, headers);
  cleanups.push(() => c.ws.terminate());
  return c;
}

async function authed(r: Running, c: TestClaims): Promise<RawClient> {
  const client = await authedRaw(r.url, c, r.cfg.collabTokenSecret);
  cleanups.push(() => client.ws.terminate());
  return client;
}

const serverText = (r: Running, c: TestClaims) => r.collab.hocuspocus.documents.get(`page:${c.pid}`)?.getText("t").toString();
const gotFull = (c: RawClient) => c.received.filter((b) => b.includes('{"type":"page_full"}')).length;
const gotBusy = (c: RawClient) => c.received.filter((b) => b.includes('{"type":"page_busy"}')).length;

describe("hardening (T16 fix round 1)", () => {
  test("the heap gate is 70 % of V8's heap limit, and a gate at or above the limit refuses to start", () => {
    const limit = v8.getHeapStatistics().heap_size_limit;
    expect(HEAP_GATE_RATIO).toBe(0.7);
    expect(DEFAULT_LIMITS.maxHeapUsedBytes).toBe(Math.floor(limit * 0.7));
    expect(DEFAULT_LIMITS.maxHeapUsedBytes).toBeLessThan(limit);
    expect(heapGateBytes(384 * 1024 * 1024)).toBe(Math.floor(384 * 1024 * 1024 * 0.7));
    expect(() => createCollab(testConfig(), { api: new FakeGo(), limits: { maxHeapUsedBytes: 1_000 }, heapSizeLimit: 1_000 })).toThrow(/heap gate/);
    expect(() => createCollab(testConfig(), { api: new FakeGo(), limits: { maxHeapUsedBytes: 999 }, heapSizeLimit: 1_000 })).not.toThrow();
  });

  test("a socket being closed is not listened to: what it sends after the close is never applied", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const name = `page:${c.pid}`;
    // An honest connection keeps the page loaded, so the assertion below is real.
    const keeper = open(r, pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj }));
    expect(await keeper.outcome).toBe("synced");
    const client = await authed(r, c);
    await waitFor(() => r.collab.hocuspocus.documents.get(name)?.getConnectionsCount() === 2);
    const d = new Y.Doc();
    d.getText("t").insert(0, "after the close");
    // A malformed message triggers the close; the valid update right behind it is
    // already on the wire and arrives before the close handshake completes.
    client.send(frame("not-a-page", 0, [0, 0]));
    client.send(updateFrame(name, Y.encodeStateAsUpdate(d)));
    expect((await client.closed).code).toBe(4400);
    await sleep(200);
    expect(r.collab.hocuspocus.documents.has(name)).toBe(true);
    expect(serverText(r, c)).toBe("");
    expect(keeper.doc.getText("t").toString()).toBe("");
  });

  test("a client ignoring the close handshake frees its slots at once and is cut within ~1 s", async () => {
    const r = await running(testConfig(), { limits: { maxConnPerProcess: 2, preauthTimeoutMs: 200 } });
    const a = await ignoringSocket(r.port);
    const b = await ignoringSocket(r.port);
    cleanups.push(() => a.socket.destroy(), () => b.socket.destroy());
    const closedAt = Date.now() + 200;
    await sleep(300); // both timed out (4401) and are closing, but ignore it
    const fresh = await raw(r);
    await sleep(50);
    expect(fresh.ws.readyState).toBe(fresh.ws.OPEN); // their process slots are free already
    const [endA, endB] = await Promise.all([a.ended, b.ended]);
    expect(endA - closedAt).toBeLessThan(1_600);
    expect(endB - closedAt).toBeLessThan(1_600);
    expect(a.received.includes(Buffer.from([0x88]))).toBe(true); // a close frame was sent first
  });

  test("the exact size is measured at most once per second per page; in between an over-estimate is refused without closing the page", async () => {
    const r = await running(testConfig(), { limits: { maxDocStateBytes: 210_000 } });
    const c = pageClaims(r.go, Date.now());
    const client = await authed(r, c);
    const name = `page:${c.pid}`;
    const local = new Y.Doc();
    const t = local.getText("t");
    const next = (ch: string) => {
      const sv = Y.encodeStateVector(local);
      t.insert(t.length, ch.repeat(50_000));
      return Y.encodeStateAsUpdate(local, sv);
    };
    const [A, B, C, D] = [next("a"), next("b"), next("c"), next("d")];
    const send = async (u: Uint8Array) => {
      client.send(updateFrame(name, u));
      await sleep(40);
    };
    // Duplicates inflate the estimate, not the document.
    for (const u of [A, A, A, B]) await send(u); // estimate ≈ 200 k
    await send(C); // over → measured (≈ 100 k + 50 k): accepted
    await waitFor(() => serverText(r, c)?.length === 150_000);
    await send(A); // estimate ≈ 200 k
    const before = gotBusy(client);
    await send(D); // over again within 1 s of the measurement: refused with page_busy, page not closed
    await waitFor(() => gotBusy(client) > before);
    expect(gotFull(client)).toBe(0); // never page_full: the page was not known to be full
    expect(serverText(r, c)?.length).toBe(150_000);
    await sleep(1_100);
    await send(D); // measured again: fits (≈ 200 k)
    await waitFor(() => serverText(r, c)?.length === 200_000);
    expect(r.collab.registry.get(c.pid)!.full).toBe(false);
  });

  test("a separate global pre-auth cap; per-IP keys group IPv6 by /64", async () => {
    expect(DEFAULT_LIMITS.preauthGlobal).toBe(100);
    expect(rateKey("2001:db8::1")).toBe("2001:db8::/64");
    expect(rateKey("2001:db8:0:0:ffff::9")).toBe("2001:db8::/64");
    expect(rateKey("2001:db8:0:1::1")).toBe("2001:db8:0:1::/64");
    expect(rateKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(rateKey("203.0.113.9")).toBe("203.0.113.9");

    const g = await running(testConfig(), { limits: { preauthGlobal: 3, preauthPerIp: 100 } });
    const three = await Promise.all([raw(g), raw(g), raw(g)]);
    await sleep(50);
    expect(three.every((x) => x.ws.readyState === x.ws.OPEN)).toBe(true);
    expect((await (await raw(g)).closed).code).toBe(4429);

    // Behind the trusted proxy (127.0.0.1), two addresses of one /64 share a budget.
    const v6 = await running(testConfig(), { limits: { preauthPerIp: 2 } });
    const xff = (ip: string) => raw(v6, { "X-Forwarded-For": ip });
    const ok = await Promise.all([xff("2001:db8::1"), xff("2001:db8::2")]);
    await sleep(50);
    expect(ok.every((x) => x.ws.readyState === x.ws.OPEN)).toBe(true);
    expect((await (await xff("2001:db8::3")).closed).code).toBe(4429);
    const other = await xff("2001:db8:0:1::1"); // another /64
    await sleep(50);
    expect(other.ws.readyState).toBe(other.ws.OPEN);
  });

  test("an update that decodes but fails to apply closes 4400 and the server stays healthy", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => consoleErr.mockRestore());
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    // The page state the crafted update was found against (clientID 1).
    const base = new Y.Doc();
    base.clientID = 1;
    base.getText("t").insert(0, "hello world");
    base.getMap("m").set("k", "v");
    const page = r.go.pages.get(c.pid)!;
    page.state = Y.encodeStateAsUpdate(base);
    page.rev = 1;
    // Decodes (Y.decodeUpdate passes) but throws inside applyUpdate (found by fuzzing).
    const evil = Uint8Array.from([1, 3, 2, 0, 196, 1, 2, 1, 3, 3, 88, 89, 90, 39, 1, 1, 109, 1, 110, 1, 40, 0, 2, 28, 1, 97, 1, 125, 1, 1, 1, 1, 0, 2]);
    expect(() => Y.decodeUpdate(evil)).not.toThrow();
    const honest = open(r, c);
    expect(await honest.outcome).toBe("synced");
    const attacker = await authed(r, pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj }));
    attacker.send(updateFrame(`page:${c.pid}`, evil));
    expect((await attacker.closed).code).toBe(4400);
    // Healthy: the honest writer keeps editing, a new connection loads and
    // converges, saving works. (A failed integration may leave part of the
    // attacker's text — accepted: a writer can insert text anyway.)
    honest.doc.getText("t").insert(0, ">");
    await waitFor(() => serverText(r, c)?.startsWith(">") === true);
    const late = open(r, pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj }));
    expect(await late.outcome).toBe("synced");
    await waitFor(() => late.doc.getText("t").toString() === serverText(r, c));
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toBe(serverText(r, c));
    expect(r.go.text(c.pid).startsWith(">")).toBe(true);
  });

  test("a token issued before a recheck or disconnect is checked with Go before admission", async () => {
    const r = await running();
    const internal = `http://127.0.0.1:${r.collab.internalAddress()!.port}`;
    const auth = { Authorization: `Bearer ${r.cfg.apiToCollabSecret.toString("utf8")}`, "Content-Type": "application/json" };
    const post = (path: string, body: unknown) => fetch(`${internal}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });

    const page = pageClaims(r.go, Date.now());
    const minted = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj }); // minted now…
    const mode: Record<string, "write" | "read" | "none"> = { [minted.uid]: "none" };
    r.go.checkMode = (p) => mode[p.userId] ?? "write";
    expect((await post("/internal/recheck", { project_id: page.prj })).status).toBe(202); // … revoked after
    const checksBefore = r.go.checks.length;
    expect(await open(r, minted).outcome).toEqual({ failed: "4403" });
    expect(r.go.checks.length).toBe(checksBefore + 1);
    expect(r.go.checks.at(-1)).toEqual([{ pageId: page.pid, userId: minted.uid, sessionId: minted.sid }]);

    // Still allowed by Go: admitted after the check.
    const fine = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj });
    expect(await open(r, fine).outcome).toBe("synced");
    // Write token, Go now says read: refused 4403 (the client comes back with a read token).
    const downgraded = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj });
    mode[downgraded.uid] = "read";
    expect(await open(r, downgraded).outcome).toEqual({ failed: "4403" });
    // Issued up to 5 s after the revocation (clock skew, whole-second exp): still checked.
    const slack = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj, exp: Math.floor(Date.now() / 1000) + 63 });
    const n0 = r.go.checks.length;
    expect(await open(r, slack).outcome).toBe("synced");
    expect(r.go.checks.length).toBe(n0 + 1);
    // Issued more than 5 s after it: no extra check.
    await sleep(1_500);
    const after = pageClaims(r.go, Date.now(), { pid: page.pid, prj: page.prj, exp: Math.floor(Date.now() / 1000) + 65 });
    const n = r.go.checks.length;
    expect(await open(r, after).outcome).toBe("synced");
    expect(r.go.checks.length).toBe(n);

    // Disconnect by session: a token of that session minted before is checked too.
    const other = pageClaims(r.go, Date.now());
    const sameSession = pageClaims(r.go, Date.now(), { pid: other.pid, prj: other.prj });
    mode[sameSession.uid] = "none";
    expect((await post("/internal/disconnect", { session_id: sameSession.sid })).status).toBe(200);
    expect(await open(r, sameSession).outcome).toEqual({ failed: "4403" });
    // The check itself failing: fail closed (4503).
    const third = pageClaims(r.go, Date.now(), { pid: other.pid, prj: other.prj });
    expect((await post("/internal/disconnect", { user_id: third.uid })).status).toBe(200);
    const check = r.go.check.bind(r.go);
    r.go.check = () => Promise.reject(new Error("api down"));
    expect(await open(r, third).outcome).toEqual({ failed: "4503" });
    r.go.check = check;
  });

  test("updates sent while the document is still loading are held and then pass the same guards", async () => {
    // Small sizes: everything held must also fit the 64 KiB pre-auth / held budgets.
    const r = await running(testConfig(), { limits: { maxDocStateBytes: 35_000 } });
    const c = pageClaims(r.go, Date.now());
    const name = `page:${c.pid}`;
    const release = r.go.holdLoads();
    const client = await rawClient(r.url);
    cleanups.push(() => client.ws.terminate());
    const local = new Y.Doc();
    const t = local.getText("t");
    const next = (ch: string) => {
      const sv = Y.encodeStateVector(local);
      t.insert(t.length, ch.repeat(10_000));
      return Y.encodeStateAsUpdate(local, sv);
    };
    // Sent before and right after authentication, while the load is held.
    client.send(updateFrame(name, next("a"))); // before auth: held, counted as pre-auth
    client.send(authFrame(name, makeToken(c, r.cfg.collabTokenSecret)));
    client.send(updateFrame(name, next("b")));
    client.send(updateFrame(name, next("c"))); // 30 k: fits
    client.send(updateFrame(name, next("d"))); // 40 k: over 35 k → refused by the gate
    await waitFor(() => r.go.loads.length === 1);
    await sleep(100);
    expect(r.collab.hocuspocus.documents.has(name)).toBe(false); // still loading
    release();
    await waitFor(() => serverText(r, c)?.length === 30_000, 5_000);
    await sleep(200);
    expect(serverText(r, c)?.length).toBe(30_000); // "d" never got past the gate
    await waitFor(() => gotFull(client) > 0);

    // A provider typing during the load ends synced (nothing dropped, no stuck unsynced change).
    const c2 = pageClaims(r.go, Date.now());
    const release2 = r.go.holdLoads();
    const p = open(r, c2);
    await waitFor(() => r.go.loads.length === 2);
    p.doc.getText("t").insert(0, "typed while loading");
    await sleep(100);
    release2();
    expect(await p.outcome).toBe("synced");
    await waitFor(() => serverText(r, c2) === "typed while loading");
    await waitFor(() => p.provider.unsyncedChanges === 0);

    // The held queue is bounded like the pre-auth queue: 9 held updates → 4429.
    const c3 = pageClaims(r.go, Date.now());
    const release3 = r.go.holdLoads();
    cleanups.push(release3);
    const raw3 = await rawClient(r.url);
    cleanups.push(() => raw3.ws.terminate());
    raw3.send(authFrame(`page:${c3.pid}`, makeToken(pageClaims(r.go, Date.now(), { pid: c3.pid, prj: c3.prj }), r.cfg.collabTokenSecret)));
    const small = new Y.Doc();
    for (let i = 0; i < 9; i++) {
      const sv = Y.encodeStateVector(small);
      small.getText("t").insert(0, String(i));
      raw3.send(updateFrame(`page:${c3.pid}`, Y.encodeStateAsUpdate(small, sv)));
    }
    expect((await raw3.closed).code).toBe(4429);
  });

  test("at most 20 open documents per user; reserved slots keep concurrent authentications under the document cap", async () => {
    expect(DEFAULT_LIMITS.maxDocsPerUser).toBe(20);
    const r = await running(testConfig(), { limits: { maxDocsPerUser: 2 } });
    const first = pageClaims(r.go, Date.now());
    const mine = (o: Partial<TestClaims> = {}) => pageClaims(r.go, Date.now(), { uid: first.uid, ...o });
    expect(await open(r, first).outcome).toBe("synced");
    const second = mine();
    expect(await open(r, second).outcome).toBe("synced");
    expect(await open(r, mine()).outcome).toEqual({ failed: "4429" }); // a third document
    expect(await open(r, mine({ pid: second.pid, prj: second.prj })).outcome).toBe("synced"); // the same one again

    // maxDocs 1, two new pages authenticating at once (both await a revocation check).
    const r2 = await running(testConfig(), { limits: { maxDocs: 1 } });
    const prj = claims(Date.now()).prj;
    const x = pageClaims(r2.go, Date.now(), { prj });
    const y = pageClaims(r2.go, Date.now(), { prj });
    r2.collab.controls.recheck(prj); // a recent revocation: both tokens get checked (an await)
    const check = r2.go.check.bind(r2.go);
    r2.go.check = async (pairs) => {
      await sleep(50); // a real round trip: both authentications wait at the same time
      return check(pairs);
    };
    const outcomes = await Promise.all([open(r2, x).outcome, open(r2, y).outcome]);
    expect(outcomes.filter((o) => o === "synced")).toHaveLength(1);
    expect(outcomes).toContainEqual({ failed: "4503" });
    expect(r2.collab.hocuspocus.documents.size).toBe(1);
  });
});
