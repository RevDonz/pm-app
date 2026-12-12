import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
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
    await waitFor(() => r.go.checks.length > 0);
    await sleep(150); // all eight are waiting
    release();
    const out = await Promise.all(eight.map((p) => p.outcome));
    expect(out.filter((o) => o === "synced")).toHaveLength(3);
    expect(out.filter((o) => typeof o === "object" && o.failed === "4429")).toHaveLength(5);
    expect(serverDoc(r, first)!.getConnectionsCount()).toBe(3);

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
    expect(Date.now() - t0).toBeLessThan(3_000);

    release();
    r.go.checkDown = true; // Go answers 503 / refuses connections
    const down = samePage(r, c);
    const t1 = Date.now();
    expect(await open(r, down).outcome).toBe("synced");
    expect(Date.now() - t1).toBeLessThan(1_000);

    const revoked = samePage(r, c);
    r.collab.controls.disconnect({ sessionId: revoked.sid });
    expect(await open(r, revoked).outcome).toEqual({ failed: "4503" });
    // Somebody else's revocation does not lock this user out.
    expect(await open(r, samePage(r, c)).outcome).toBe("synced");

    const unchecked = logs.lines.filter((l) => l.includes("without an access check"));
    expect(unchecked).toHaveLength(3);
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
    const t0 = Date.now();
    const fifty = Array.from({ length: 50 }, () => open(r, samePage(r, c)));
    const out = await Promise.all(fifty.map((p) => p.outcome));
    expect(out.every((o) => o === "synced")).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(r.go.maxChecksInFlight).toBeLessThanOrEqual(2);
    expect(r.go.checks.length).toBeLessThanOrEqual(8);
    const asked = r.go.checks.flat().map((p) => p.userId);
    expect(asked).toHaveLength(50); // each asked exactly once
    expect(new Set(asked).size).toBe(50);
    expect(serverDoc(r, c)!.getConnectionsCount()).toBe(50);
  }, 20_000);

  test("sockets waiting for their check do not use up the address's pre-auth slots, and the 5 s limit still ends a late token", async () => {
    const r = await running(testConfig(), { limits: { preauthPerIp: 2, preauthTimeoutMs: 1_200 } });
    const c = pageClaims(r.go, Date.now());
    const release = r.go.holdChecks();
    cleanups.push(release);
    const waiting: RawClient[] = [];
    for (let i = 0; i < 4; i++) {
      const s = await raw(r);
      const n = r.go.checks.flat().length;
      s.send(authFrame(`page:${c.pid}`, makeToken(samePage(r, c), r.cfg.collabTokenSecret)));
      if (i < 2) await waitFor(() => r.go.checks.flat().length > n);
      else await sleep(30);
      waiting.push(s);
    }
    expect(waiting.map((s) => s.ws.readyState === s.ws.OPEN)).toEqual([true, true, true, true]);
    // A slot is given back once: two anonymous sockets fit, a third does not,
    // also after one of the waiting sockets has closed.
    const anon = [await raw(r), await raw(r)];
    await sleep(30);
    expect(anon.every((s) => s.ws.readyState === s.ws.OPEN)).toBe(true);
    waiting[0]!.ws.close();
    await waiting[0]!.closed;
    await sleep(30);
    expect((await (await raw(r)).closed).code).toBe(4429);
    // The limit counts from the connect, whatever the check is doing.
    expect((await waiting[3]!.closed).code).toBe(4401);
    expect(r.collab.hocuspocus.documents.size).toBe(0);
  });
});
