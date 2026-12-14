import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { HttpApiClient, type ApiClient, type CheckFailure } from "../src/api.js";
import { DEFAULT_LIMITS, PREAUTH_PER_IP } from "../src/limits.js";
import { FakeGo } from "./fakeApi.js";
import {
  authFrame,
  authedRaw,
  BASE_URL,
  captureLogs,
  claims,
  connectProvider,
  frame,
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

/** Another user's token for the same page. */
function samePage(r: Running, c: TestClaims, o: Partial<TestClaims> = {}): TestClaims {
  return pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj, ...o });
}

/** The 5 s between re-checks of unverified connections, shortened. */
const FAST = { unverifiedRecheckMs: 200 };

/** Resolves once no check was made for several re-check intervals (FAST or shorter). */
async function stopsAsking(r: Running): Promise<void> {
  let n = -1;
  let since = Date.now();
  await waitFor(() => {
    if (r.go.checks.length !== n || r.go.checksInFlight > 0) {
      n = r.go.checks.length;
      since = Date.now();
    }
    return Date.now() - since > 1_000;
  }, 15_000);
}

const serverDoc = (r: Running, c: TestClaims) => r.collab.hocuspocus.documents.get(`page:${c.pid}`);
const serverText = (r: Running, c: TestClaims) => serverDoc(r, c)?.getText("t").toString();

describe("access check on every connect (T16b)", () => {
  test("a revoked user with a saved token and no push cannot open an already loaded document, neither to read nor to write", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const keeper = open(r, c);
    expect(await keeper.outcome).toBe("synced");
    keeper.doc.getText("t").insert(0, "CONFIDENTIAL");
    await waitFor(() => serverText(r, c) === "CONFIDENTIAL");

    // Removed in Go; the push was lost: collab has heard nothing.
    const gone = claims(0).uid;
    r.go.checkMode = (p) => (p.userId === gone ? "none" : "write");
    for (const m of ["w", "r"] as const) {
      const saved = samePage(r, c, { uid: gone, m });
      const client = await authedRaw(r.url, saved, r.cfg.collabTokenSecret);
      cleanups.push(() => client.ws.terminate());
      const d = new Y.Doc();
      d.getText("t").insert(0, "INTRUDER");
      if (client.ws.readyState === client.ws.OPEN) client.send(updateFrame(`page:${c.pid}`, Y.encodeStateAsUpdate(d)));
      expect((await client.closed).code, m).toBe(4403);
      expect(Buffer.concat(client.received).includes("CONFIDENTIAL"), m).toBe(false);
      expect(r.go.checks.at(-1), m).toEqual([{ pageId: c.pid, userId: gone, sessionId: saved.sid }]);
      // A provider is told the same through its authentication failure.
      expect(await open(r, samePage(r, c, { uid: gone, m })).outcome, m).toEqual({ failed: "4403" });
    }
    await sleep(100);
    expect(serverText(r, c)).toBe("CONFIDENTIAL");
    expect(serverDoc(r, c)!.getConnectionsCount()).toBe(1);
    expect(keeper.closeCodes).toEqual([]);
  });

  test("the per-user, per-document and memory limits hold for connects that wait for a slow check together", async () => {
    const r = await running(testConfig(), { limits: { maxConnPerUser: 3 } });
    const first = pageClaims(r.go, Date.now());
    let release = r.go.holdChecks();
    const eight = Array.from({ length: 8 }, () => open(r, samePage(r, first, { uid: first.uid })));
    // While three wait: the rest is closed already, not parked behind the check.
    await waitFor(() => eight.filter((p) => p.closeCodes.includes(4429)).length === 5);
    release();
    const out = await Promise.all(eight.map((p) => p.outcome));
    expect(out.filter((o) => o === "synced")).toHaveLength(3);
    expect(out.filter((o) => typeof o === "object" && o.failed === "4429")).toHaveLength(5);
    expect(serverDoc(r, first)!.getConnectionsCount()).toBe(3);
    // Waiting sockets count too: the other five were refused without asking Go.
    expect(r.go.checks.flat()).toHaveLength(3);

    const r2 = await running(testConfig(), { limits: { maxDocsPerUser: 2 } });
    const u = claims(0).uid;
    release = r2.go.holdChecks();
    const docs = Array.from({ length: 5 }, () => open(r2, pageClaims(r2.go, Date.now(), { uid: u })));
    await waitFor(() => r2.go.checks.length > 0);
    await sleep(150);
    release();
    const out2 = await Promise.all(docs.map((p) => p.outcome));
    expect(out2.filter((o) => o === "synced")).toHaveLength(2);

    const r3 = await running(testConfig(), { limits: { maxDocs: 2 } });
    release = r3.go.holdChecks();
    const pages = Array.from({ length: 5 }, () => open(r3, pageClaims(r3.go, Date.now())));
    await waitFor(() => r3.go.checks.length > 0);
    await sleep(150);
    release();
    const out3 = await Promise.all(pages.map((p) => p.outcome));
    expect(out3.filter((o) => o === "synced")).toHaveLength(2);
    expect(out3.filter((o) => typeof o === "object" && o.failed === "4503")).toHaveLength(3);
    expect(r3.collab.hocuspocus.documents.size).toBe(2);
  });

  test("one socket stays one user while checks run: a second identity is refused 4401; a socket gone during its check takes no slot", async () => {
    const r = await running(testConfig(), { limits: { maxConnPerUser: 1 } });
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now());
    let release = r.go.holdChecks();
    const two = await raw(r);
    two.send(authFrame(`page:${a.pid}`, makeToken(a, r.cfg.collabTokenSecret)));
    two.send(authFrame(`page:${b.pid}`, makeToken(b, r.cfg.collabTokenSecret)));
    expect((await two.closed).code).toBe(4401);
    release();

    const c = pageClaims(r.go, Date.now());
    release = r.go.holdChecks();
    const n = r.go.checks.length;
    const left = await raw(r);
    left.send(authFrame(`page:${c.pid}`, makeToken(c, r.cfg.collabTokenSecret)));
    await waitFor(() => r.go.checks.length > n);
    left.ws.terminate();
    await sleep(50);
    release();
    await sleep(50);
    expect(r.collab.hocuspocus.documents.size).toBe(0);
    expect(await open(r, samePage(r, c, { uid: c.uid })).outcome).toBe("synced"); // the user's only slot is free
  });

  test("no answer within 2 s, or the api down: accepted when nothing was revoked, refused 4503 when a revocation was noted; the log names nobody", async () => {
    const logs = captureLogs();
    cleanups.push(() => logs.restore());
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    expect(await open(r, c).outcome).toBe("synced"); // the page is loaded

    const release = r.go.holdChecks(); // Go hangs
    cleanups.push(release);
    const slow = samePage(r, c);
    const t0 = Date.now();
    expect(await open(r, slow).outcome).toBe("synced");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_900);
    expect(Date.now() - t0).toBeLessThan(5_000);

    release();
    r.go.checkDown = true; // Go answers 503 / refuses connections
    const down = samePage(r, c);
    const t1 = Date.now();
    expect(await open(r, down).outcome).toBe("synced");
    expect(Date.now() - t1).toBeLessThan(1_900); // refused at once: no waiting

    const revoked = samePage(r, c);
    r.collab.controls.disconnect({ sessionId: revoked.sid });
    expect(await open(r, revoked).outcome).toEqual({ failed: "4503" });
    // Somebody else's revocation does not lock this user out.
    expect(await open(r, samePage(r, c)).outcome).toBe("synced");

    const unchecked = logs.lines.filter((l) => l.includes("without an access check"));
    expect(unchecked.map((l) => JSON.parse(l).reason)).toEqual(["api_slow", "api_unreachable", "api_unreachable"]);
    const refusal = logs.lines.map((l) => JSON.parse(l)).find((l) => l.code === 4503);
    expect(refusal).toMatchObject({ reason: "revocation_check_failed", check: "api_unreachable" });
    for (const line of logs.lines) {
      for (const who of [c, slow, down, revoked]) {
        for (const id of [who.uid, who.sid, who.jti]) expect(line).not.toContain(id);
      }
    }
  });

  test("a project archived after the token was issued: the write token gets 4403, the new read token connects read-only and stays", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const saved = samePage(r, c, { m: "w" });
    r.go.checkMode = () => "read"; // archived; no push heard
    expect(await open(r, saved).outcome).toEqual({ failed: "4403" });
    // The push arrives as well: the fresh read token is still fine.
    r.collab.controls.recheck(c.prj);
    const fresh = open(r, samePage(r, c, { uid: saved.uid, sid: saved.sid, m: "r" }));
    expect(await fresh.outcome).toBe("synced");
    const conn = serverDoc(r, c)!.getConnections()[0]!;
    expect(conn.readOnly).toBe(true);
    await r.collab.rechecker.runOnce();
    await sleep(50);
    expect(fresh.closeCodes).toEqual([]);
  });

  test("a revocation noted while the check runs: Go is asked again and the new answer counts", async () => {
    for (const push of ["project", "session", "user"] as const) {
      const r = await running();
      const c = pageClaims(r.go, Date.now());
      let mode: "write" | "none" = "write";
      r.go.checkMode = () => mode;
      const release = r.go.holdChecks();
      const p = open(r, c);
      await waitFor(() => r.go.checks.length === 1); // Go answered "write" …
      mode = "none"; // … and revoked right after
      if (push === "project") r.collab.controls.recheck(c.prj);
      else r.collab.controls.disconnect(push === "session" ? { sessionId: c.sid } : { userId: c.uid });
      release();
      expect(await p.outcome, push).toEqual({ failed: "4403" });
      expect(r.go.checks, push).toHaveLength(2);
      expect(r.collab.hocuspocus.documents.size, push).toBe(0);
    }
    // Still allowed after the second answer: connected. Another project's push: one check.
    for (const own of [true, false]) {
      const r = await running();
      const c = pageClaims(r.go, Date.now());
      const release = r.go.holdChecks();
      const p = open(r, c);
      await waitFor(() => r.go.checks.length === 1);
      r.collab.controls.recheck(own ? c.prj : claims(0).prj);
      release();
      expect(await p.outcome).toBe("synced");
      expect(r.go.checks).toHaveLength(own ? 2 : 1);
    }
  });

  test("a revocation noted while the document loads: checked again before the connection attaches, so nothing is shown or written", async () => {
    const r = await running();
    const page = r.go.addPage({ text: "CONFIDENTIAL" });
    const c = claims(Date.now(), { pid: page.pageId, prj: page.projectId });
    const stays = samePage(r, c);
    const releaseLoad = r.go.holdLoads();
    const bad = await authedRaw(r.url, c, r.cfg.collabTokenSecret); // authenticated, loading
    cleanups.push(() => bad.ws.terminate());
    const ok = open(r, stays);
    await waitFor(() => r.go.loads.length === 1 && r.go.checks.flat().length === 2);
    const d = new Y.Doc();
    d.getText("t").insert(0, "INTRUDER");
    bad.send(updateFrame(`page:${c.pid}`, Y.encodeStateAsUpdate(d)));
    await sleep(50);

    r.go.checkMode = (p) => (p.userId === c.uid ? "none" : "write");
    const n = r.go.checks.flat().length;
    r.collab.controls.recheck(c.prj); // collects nothing: nobody is attached yet
    await sleep(50);
    expect(r.go.checks.flat()).toHaveLength(n);
    releaseLoad();
    expect((await bad.closed).code).toBe(4403);
    expect(Buffer.concat(bad.received).includes("CONFIDENTIAL")).toBe(false);
    expect(await ok.outcome).toBe("synced"); // the colleague who was loading too is not disturbed
    await waitFor(() => ok.doc.getText("t").toString() === "CONFIDENTIAL");
    await sleep(100);
    expect(serverText(r, c)).toBe("CONFIDENTIAL");
    expect(serverDoc(r, c)!.getConnectionsCount()).toBe(1);
    ok.doc.getText("t").insert(0, "still ");
    await waitFor(() => serverText(r, c) === "still CONFIDENTIAL");

    // Alone on the page: the loaded document does not stay behind. No answer: refused (4503).
    for (const [down, code] of [[false, "4403"], [true, "4503"]] as const) {
      const r2 = await running();
      const c2 = pageClaims(r2.go, Date.now());
      const release2 = r2.go.holdLoads();
      const p2 = open(r2, c2);
      await waitFor(() => r2.go.loads.length === 1);
      r2.go.checkMode = () => "none";
      r2.go.checkDown = down;
      r2.collab.controls.recheck(c2.prj);
      release2();
      expect(await p2.outcome).toEqual({ failed: code });
      await waitFor(() => r2.collab.hocuspocus.documents.size === 0 && r2.collab.registry.size === 0);
    }
  });

  test("two pages loading on one socket, both revoked: the close for one does not let the other's text out", async () => {
    const r = await running();
    const prj = claims(0).prj;
    const pages = ["FIRST", "SECOND"].map((text) => r.go.addPage({ projectId: prj, text: `CONFIDENTIAL ${text}` }));
    const a = claims(Date.now(), { pid: pages[0]!.pageId, prj });
    const b = claims(Date.now(), { pid: pages[1]!.pageId, prj, uid: a.uid, sid: a.sid });
    const release = r.go.holdLoads();
    const s = await raw(r);
    for (const c of [a, b]) {
      s.send(authFrame(`page:${c.pid}`, makeToken(c, r.cfg.collabTokenSecret)));
      s.send(frame(`page:${c.pid}`, 0, [0, 1, 0])); // sync step 1: "send me everything"
    }
    await waitFor(() => r.go.loads.length === 2);
    r.go.checkMode = () => "none";
    r.collab.controls.recheck(prj);
    release();
    expect((await s.closed).code).toBe(4403);
    expect(Buffer.concat(s.received).includes("CONFIDENTIAL")).toBe(false);
    await waitFor(() => r.collab.hocuspocus.documents.size === 0 && r.collab.registry.size === 0);
  });

  test("a page deleted while it loads (evict) is not opened", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now(), { m: "r" });
    const release = r.go.holdLoads();
    const p = open(r, c);
    await waitFor(() => r.go.loads.length === 1); // Go read the page …
    r.go.pages.get(c.pid)!.deleted = true; // … then it was deleted
    r.collab.controls.evict(c.pid, "");
    release();
    expect(await p.outcome).toEqual({ failed: "4403" });
    await waitFor(() => r.collab.hocuspocus.documents.size === 0);
  });

  test("50 reconnects at once: at most 2 checks in flight, few calls, everybody in well within the 5 s pre-auth limit", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    r.go.checkDelayMs = 300;
    const fifty = Array.from({ length: 50 }, () => open(r, samePage(r, c)));
    // A connect over the 5 s limit would be closed 4401 instead.
    const out = await Promise.all(fifty.map((p) => p.outcome));
    expect(out.every((o) => o === "synced")).toBe(true);
    expect(r.go.maxChecksInFlight).toBeLessThanOrEqual(2);
    expect(r.go.checks.length).toBeLessThanOrEqual(25); // shared calls (normally 3 to 5)
    expect(new Set(r.go.checks.flat().map((p) => p.userId)).size).toBe(50);
    expect(serverDoc(r, c)!.getConnectionsCount()).toBe(50);
  }, 20_000);

  test("50 reconnects to 50 pages at once: checks and loads compete for Go's 4 slots and everybody gets in", async () => {
    const r = await running();
    r.go.readSlots = 4;
    r.go.checkDelayMs = 100;
    r.go.loadDelayMs = 100;
    const cs = Array.from({ length: 50 }, (_, i) => {
      const page = r.go.addPage({ text: `page ${i}` });
      return claims(Date.now(), { pid: page.pageId, prj: page.projectId });
    });
    const ps = cs.map((c) => open(r, c));
    expect(await Promise.all(ps.map((p) => p.outcome))).toEqual(ps.map(() => "synced"));
    ps.forEach((p, i) => expect(p.doc.getText("t").toString()).toBe(`page ${i}`));
    expect(r.go.maxChecksInFlight).toBeLessThanOrEqual(2);
    expect(r.go.maxReadsInFlight).toBeGreaterThan(2); // they did compete
    expect(new Set(r.go.loads).size).toBe(50);
    expect(r.go.loads).toHaveLength(50);
  }, 30_000);

  test("a burst against a slow api (1.2 s per check, 60 connects): all get in, and those let in unchecked are checked soon after", async () => {
    const r = await running(testConfig(), { limits: FAST });
    const c = pageClaims(r.go, Date.now());
    const logs = captureLogs();
    cleanups.push(() => logs.restore());
    r.go.checkDelayMs = 1_200;
    const cs = Array.from({ length: 60 }, () => samePage(r, c));
    // The last one to be asked about was removed; nobody told collab.
    const revoked = cs.at(-1)!;
    r.go.checkMode = (p) => (p.userId === revoked.uid ? "none" : "write");
    const ps = cs.map((x) => open(r, x));
    const out = await Promise.all(ps.map((p) => p.outcome));
    expect(out.slice(0, -1).every((o) => o === "synced")).toBe(true);
    // Refused at the door, or let in unchecked and closed by the re-check: never left in.
    await waitFor(() => ps.at(-1)!.closeCodes.includes(4403), 15_000);
    await waitFor(() => new Set(r.go.checks.flat().map((p) => p.userId)).size === 60, 15_000);
    await waitFor(() => serverDoc(r, c)!.getConnectionsCount() === 59, 10_000);
    await stopsAsking(r); // every answered connection is asked about no further
    expect(r.go.maxChecksInFlight).toBeLessThanOrEqual(2);
    expect(ps.slice(0, -1).every((p) => p.closeCodes.length === 0)).toBe(true);
  }, 45_000);

  test("api down at the connect, back a few seconds later: the revoked user and the stale writer are closed at the next re-check (every 5 s), the others stay", async () => {
    expect([DEFAULT_LIMITS.unverifiedRecheckMs, DEFAULT_LIMITS.unverifiedMaxBadMs]).toEqual([5_000, 30_000]);
    const r = await running(testConfig(), { limits: FAST });
    const c = pageClaims(r.go, Date.now());
    const [gone, archived, fine, reader] = [samePage(r, c), samePage(r, c), samePage(r, c), samePage(r, c, { m: "r" })];
    const modes: Record<string, "write" | "read" | "none"> = { [gone.uid]: "none", [archived.uid]: "read", [reader.uid]: "read" };
    r.go.checkMode = (p) => modes[p.userId] ?? "write";
    r.go.checkDown = true;
    const ps = [gone, archived, fine, reader].map((x) => open(r, x));
    for (const p of ps) expect(await p.outcome).toBe("synced");
    const before = r.go.checks.length;
    await waitFor(() => r.go.checks.length > before + 1); // asked again while still down …
    await sleep(200);
    expect(ps.flatMap((p) => p.closeCodes)).toEqual([]); // … which closes nobody
    r.go.checkDown = false;
    await waitFor(() => ps[0]!.closeCodes.includes(4403) && ps[1]!.closeCodes.includes(4403), 10_000); // not the 60 s re-check
    await sleep(200);
    expect([ps[2]!.closeCodes, ps[3]!.closeCodes]).toEqual([[], []]);
    await stopsAsking(r);
  }, 30_000);

  test("an unverified connection is closed 4503 after 30 s of bad answers in a row; any other result starts the clock again; verified ones stay; typed text is stored later", async () => {
    let ahead = 0; // the clock is moved, the test does not wait 30 s
    const r = await running(testConfig(), { now: () => Date.now() + ahead, limits: { unverifiedRecheckMs: 30 } });
    const at = () => Date.now() + ahead;
    const c = pageClaims(r.go, at());
    const verified = open(r, c);
    expect(await verified.outcome).toBe("synced");
    r.go.checkDown = true;
    const join = async () => {
      r.go.checkFailure = "api_unreachable";
      const p = open(r, pageClaims(r.go, at(), { pid: c.pid, prj: c.prj }));
      expect(await p.outcome).toBe("synced");
      return p;
    };
    /** Every re-check from now on fails like this; two of them have been handled. */
    const answers = async (why: CheckFailure) => {
      r.go.checkFailure = why;
      const n = r.go.checks.length;
      await waitFor(() => r.go.checks.length >= n + 3);
    };

    // Bad answers for 30 s: closed, not earlier.
    const p = await join();
    r.go.storeDown = true; // a wrong secret fails the saves too
    p.doc.getText("t").insert(0, "typed before the close");
    await waitFor(() => serverText(r, c) === "typed before the close");
    await answers("bad_answer");
    ahead += 29_000;
    await answers("bad_answer");
    expect(p.closeCodes).toEqual([]);
    ahead += 1_500;
    await waitFor(() => p.closeCodes.includes(4503));

    // Unreachable or slow in between: the 30 s start again.
    for (const other of ["api_unreachable", "api_slow"] as const) {
      const q = await join();
      await answers("bad_answer");
      ahead += 20_000;
      await answers(other);
      await answers("bad_answer");
      ahead += 20_000;
      await answers("bad_answer");
      expect(q.closeCodes, other).toEqual([]);
      ahead += 11_000;
      await waitFor(() => q.closeCodes.includes(4503));
    }

    // A real answer in between: verified, and bad answers no longer matter.
    const s = await join();
    await answers("bad_answer");
    ahead += 20_000;
    r.go.checkDown = false;
    await stopsAsking(r);
    r.go.checkDown = true;
    r.go.checkFailure = "bad_answer";
    ahead += 60_000;
    await sleep(150);
    expect(s.closeCodes).toEqual([]);
    expect(verified.closeCodes).toEqual([]);

    // Everybody leaves while the saves still fail; the text waits with the saver.
    s.destroy();
    verified.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.go.text(c.pid)).toBe("");
    r.go.storeDown = false;
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toBe("typed before the close");
    expect(r.go.violations).toEqual([]);
  }, 30_000);

  test("only an unreachable or slow api lets a connect in without an answer; a wrong secret, a 500 or a malformed answer closes 4503", async () => {
    // The real HTTP client against a server that answers check with a fixed reply.
    let reply: { status: number; body: string } | "hang up" | "hang" = "hang";
    const server = http.createServer((req, res) => {
      req.resume();
      if (reply === "hang up") return void req.socket.destroy();
      if (reply === "hang") return;
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(reply.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => (server.closeAllConnections(), server.close()));
    const client = new HttpApiClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, Buffer.from("s".repeat(40)));
    const go = new FakeGo();
    const api: ApiClient = { load: (id) => go.load(id), store: (s) => go.store(s), check: (p, ms) => client.check(p, ms) };
    const r = await running(testConfig(), { api, limits: { accessCheckTimeoutMs: 500 } });
    const logs = captureLogs();
    cleanups.push(() => logs.restore());
    const attempt = async (x: typeof reply) => {
      reply = x;
      logs.lines.length = 0;
      const c = pageClaims(go, Date.now());
      const outcome = await open(r, c).outcome;
      for (const line of logs.lines) for (const id of [c.uid, c.sid, c.pid, c.jti]) if (line.includes("access check")) expect(line).not.toContain(id);
      return outcome;
    };
    const body = '{"error":{"code":"x","message":"y"}}';
    for (const x of ["hang up", "hang", { status: 502, body }, { status: 503, body }, { status: 504, body }] as const) {
      expect(await attempt(x), JSON.stringify(x)).toBe("synced");
    }
    const loads = go.loads.length;
    for (const x of [{ status: 400, body }, { status: 401, body }, { status: 500, body }, { status: 404, body }, { status: 302, body: "" }, { status: 200, body: "<html>" }, { status: 200, body: "{}" }]) {
      expect(await attempt(x), JSON.stringify(x)).toEqual({ failed: "4503" });
      expect(logs.lines.some((l) => l.includes('"level":"error"') && l.includes('"reason":"bad_answer"'))).toBe(true);
    }
    expect(go.loads).toHaveLength(loads); // nothing was even loaded for them
    // Answered, but this user is not in the answer: refused.
    expect(await attempt({ status: 200, body: '{"results":[]}' })).toEqual({ failed: "4403" });
  }, 30_000);

  test("the real per-address limit (5): seven sockets may wait for their check, anonymous ones are still limited, each slot is given back once", async () => {
    // Long limits: only the counting is tested here, however slow the machine is.
    const r = await running(testConfig(), { limits: { preauthPerIp: PREAUTH_PER_IP, preauthTimeoutMs: 60_000, accessCheckTimeoutMs: 60_000 } });
    expect(PREAUTH_PER_IP).toBe(5);
    const c = pageClaims(r.go, Date.now());
    const release = r.go.holdChecks();
    cleanups.push(release);
    const waiting: RawClient[] = [];
    for (let i = 0; i < 7; i++) {
      const s = await raw(r);
      s.send(authFrame(`page:${c.pid}`, makeToken(samePage(r, c), r.cfg.collabTokenSecret)));
      s.ws.ping(); // answered after the token was handled
      await new Promise((resolve) => s.ws.once("pong", resolve));
      waiting.push(s);
    }
    const isOpen = (s: RawClient) => s.ws.readyState === s.ws.OPEN;
    expect(waiting.every(isOpen)).toBe(true);
    const anon: RawClient[] = [];
    for (let i = 0; i < 5; i++) anon.push(await raw(r));
    expect((await (await raw(r)).closed).code).toBe(4429);
    waiting[0]!.ws.close();
    await waiting[0]!.closed;
    await sleep(50);
    expect((await (await raw(r)).closed).code).toBe(4429); // its slot was free long ago
    expect(anon.every(isOpen)).toBe(true);
    release();
    await waitFor(() => serverDoc(r, c)?.getConnectionsCount() === 6, 10_000);
  }, 30_000);

  test("the pre-auth time limit counts from the connect, also while the check runs", async () => {
    const r = await running(testConfig(), { limits: { preauthTimeoutMs: 800, accessCheckTimeoutMs: 60_000 } });
    const c = pageClaims(r.go, Date.now());
    cleanups.push(r.go.holdChecks());
    const s = await raw(r);
    s.send(authFrame(`page:${c.pid}`, makeToken(c, r.cfg.collabTokenSecret)));
    expect((await s.closed).code).toBe(4401);
    expect(r.collab.hocuspocus.documents.size).toBe(0);
  });
});
