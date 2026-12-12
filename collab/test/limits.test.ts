import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import {
  AWARENESS_MAX_BYTES,
  AWARENESS_PER_SEC,
  CLOSE,
  MAX_BYTES_PER_MIN,
  MAX_CONN_PER_PROCESS,
  MAX_CONN_PER_USER,
  MAX_DOC_STATE_BYTES,
  MAX_DOCS,
  MAX_MESSAGE_BYTES,
  MAX_MSG_PER_SEC,
  MAX_UNSAVED_BYTES,
  PREAUTH_MAX_BYTES,
  PREAUTH_MAX_MESSAGES,
  PREAUTH_PER_IP,
  PREAUTH_TIMEOUT_MS,
  WindowCounter,
  WorkBudget,
  CLOSE_UPDATE,
  MAX_UPDATE_MS,
  MAX_LOAD_MS,
  MAX_WORK_MS_PER_MIN,
  REJECTED_KEEP_MS,
  GAP_MAX_MESSAGES,
  GAP_MAX_BYTES,
  GAP_MAX_MS,
} from "../src/limits.js";
import {
  authFrame,
  authedRaw,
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
import { pageText, textIn } from "./ydoc.js";
import { ranOut, withDeadline } from "../src/deadline.js";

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

async function raw(r: Running): Promise<RawClient> {
  const c = await rawClient(r.url);
  cleanups.push(() => c.ws.terminate());
  return c;
}

async function authed(r: Running, c: TestClaims): Promise<RawClient> {
  const client = await authedRaw(r.url, c, r.cfg.collabTokenSecret);
  cleanups.push(() => client.ws.terminate());
  return client;
}

const serverText = (r: Running, c: TestClaims) => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`));

describe("limits", () => {
  test("a person's work runs off over a minute; once it is spent nothing is done until then", () => {
    const work = new WorkBudget(6_000); // 100 ms run off per second
    work.add("a", 5_900, 0);
    expect(work.spent("a", 0)).toBe(false);
    work.add("a", 4_000, 0); // the last piece may go over
    expect(work.spent("a", 0)).toBe(true);
    expect(work.spent("b", 0)).toBe(false);
    expect(work.spent("a", 38_000)).toBe(true);
    expect(work.spent("a", 39_100)).toBe(false);
  });

  test("a deadline stops a loop without end, passes results and errors on, and works again afterwards", () => {
    let error: unknown;
    const start = Date.now();
    try {
      withDeadline(50, () => {
        for (;;);
      });
    } catch (err) {
      error = err;
    }
    expect(ranOut(error)).toBe(true);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(withDeadline(1_000, () => 42)).toBe(42);
    expect(() => withDeadline(1_000, () => { throw new Error("mine"); })).toThrow("mine");
    expect(ranOut(new Error("mine"))).toBe(false);
  });

  test("the limit constants are the spec's values", () => {
    // PREAUTH_PER_IP: the spec's 20, lowered to 5 by controller ruling (AppSec N1).
    expect([PREAUTH_TIMEOUT_MS, PREAUTH_MAX_MESSAGES, PREAUTH_MAX_BYTES, PREAUTH_PER_IP]).toEqual([5_000, 8, 64 * 1024, 5]);
    expect([MAX_CONN_PER_USER, MAX_CONN_PER_PROCESS, MAX_MSG_PER_SEC, MAX_BYTES_PER_MIN]).toEqual([10, 500, 30, 4 * 1024 * 1024]);
    expect([MAX_MESSAGE_BYTES, MAX_DOC_STATE_BYTES, AWARENESS_MAX_BYTES, AWARENESS_PER_SEC]).toEqual([1024 * 1024, 2 * 1024 * 1024, 4 * 1024, 5]);
    expect([MAX_DOCS, MAX_UNSAVED_BYTES]).toEqual([300, 128 * 1024 * 1024]);
    expect(CLOSE).toMatchObject({ MALFORMED: 4400, UNAUTHORIZED: 4401, FORBIDDEN: 4403, LOAD_REFUSED: 4404, PAGE_DELETED: 4410, RATE_LIMITED: 4429, BUSY: 4503, TOO_BIG: 1009 });
    expect(CLOSE_UPDATE).toEqual({
      malformed: { code: 4400, reason: "malformed" },
      hostile: { code: 4400, reason: "refused" },
      schema: { code: 4406, reason: "schema" },
      resync: { code: 4409, reason: "resync" },
      work: { code: 4429, reason: "work" },
    });
    expect([MAX_UPDATE_MS, MAX_LOAD_MS, MAX_WORK_MS_PER_MIN, REJECTED_KEEP_MS]).toEqual([4_000, 5_000, 10_000, 3_600_000]);
    expect([GAP_MAX_MESSAGES, GAP_MAX_BYTES, GAP_MAX_MS]).toEqual([64, 256 * 1024, 10_000]);
    const w = new WindowCounter(1_000, 3);
    expect([w.hit(0), w.hit(10), w.hit(20), w.hit(30)]).toEqual([true, true, true, false]);
    expect(w.hit(1_011)).toBe(true); // the first two hits left the window
    const bytes = new WindowCounter(60_000, 100);
    expect([bytes.hit(0, 60), bytes.hit(1, 40), bytes.hit(2, 1)]).toEqual([true, true, false]);
  });

  // Brief name said "the 21st"; the per-IP cap is 5 since the AppSec N1 ruling.
  test("no auth within 5 s → closed 4401; a 9th pre-auth message or 64 KiB + 1 → closed 4429; the 6th pre-auth connection from one IP → 4429", async () => {
    const r = await running(testConfig(), { limits: { preauthPerIp: PREAUTH_PER_IP } });
    const name = `page:${claims(Date.now()).pid}`;
    // Silent: closed 4401 after 5 s.
    const silent = await raw(r);
    const t0 = Date.now();
    expect((await silent.closed).code).toBe(4401);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4_900);
    expect(Date.now() - t0).toBeLessThan(5_600); // collab's own timer, not Hocuspocus's 6 s backstop
    // 8 messages are fine, the 9th closes.
    const chatty = await raw(r);
    for (let i = 0; i < 8; i++) chatty.send(frame(name, 0, [0, 0]));
    await sleep(100);
    expect(chatty.ws.readyState).toBe(chatty.ws.OPEN);
    chatty.send(frame(name, 0, [0, 0]));
    expect((await chatty.closed).code).toBe(4429);
    // 64 KiB is fine, one more byte closes.
    const big = await raw(r);
    const head = frame(name, 0, [0]);
    big.send(Buffer.concat([head, Buffer.alloc(PREAUTH_MAX_BYTES - head.length)])); // exactly 64 KiB
    await sleep(100);
    expect(big.ws.readyState).toBe(big.ws.OPEN);
    big.send(Buffer.from([0]));
    expect((await big.closed).code).toBe(4429);
    // 5 pre-auth sockets from one IP are fine, the 6th is closed 4429.
    const twenty = await Promise.all(Array.from({ length: PREAUTH_PER_IP }, () => raw(r)));
    await sleep(50);
    expect(twenty.every((c) => c.ws.readyState === c.ws.OPEN)).toBe(true);
    const extra = await raw(r);
    expect((await extra.closed).code).toBe(4429);
    // Once one of them authenticates, its slot is free again.
    const c = pageClaims(r.go, Date.now());
    twenty[0]!.send(authFrame(`page:${c.pid}`, makeToken(c, r.cfg.collabTokenSecret)));
    await waitFor(() => twenty[0]!.received.length > 0);
    const again = await raw(r);
    await sleep(50);
    expect(again.ws.readyState).toBe(again.ws.OPEN);
  }, 20_000);

  test("11th connection of one user → 4429; 501st of the process → 4503", async () => {
    const r = await running();
    const first = pageClaims(r.go, Date.now());
    const sameUser = (i: number) => (i === 0 ? first : pageClaims(r.go, Date.now(), { uid: first.uid }));
    const ten = Array.from({ length: 10 }, (_, i) => open(r, sameUser(i)));
    for (const p of ten) expect(await p.outcome).toBe("synced");
    const eleventh = open(r, sameUser(10));
    expect(await eleventh.outcome).toEqual({ failed: "4429" });
    await waitFor(() => eleventh.closeCodes.includes(4429));
    // Another user is not affected.
    expect(await open(r, pageClaims(r.go, Date.now())).outcome).toBe("synced");

    // The process: 500 sockets in all (pre-auth ones count too), the 501st is closed 4503.
    const r2 = await running(testConfig(), { limits: { preauthPerIp: 10_000, preauthGlobal: 10_000 } });
    const sockets = await Promise.all(Array.from({ length: MAX_CONN_PER_PROCESS }, () => raw(r2)));
    await sleep(100);
    expect(sockets.filter((s) => s.ws.readyState === s.ws.OPEN)).toHaveLength(500);
    const over = await raw(r2);
    expect((await over.closed).code).toBe(4503);
    sockets[0]!.ws.close();
    await sockets[0]!.closed;
    await sleep(50);
    const room = await raw(r2);
    await sleep(50);
    expect(room.ws.readyState).toBe(room.ws.OPEN);
  }, 30_000);

  test("31 messages in one second or 4 MiB + 1 in a minute → closed 4429", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const name = `page:${c.pid}`;
    const fast = await authed(r, c);
    // QueryAwareness (3) is harmless. With the auth frame, 30 messages within a
    // second pass; the 31st closes.
    for (let i = 0; i < 29; i++) fast.send(frame(name, 3));
    await sleep(100);
    expect(fast.ws.readyState).toBe(fast.ws.OPEN);
    fast.send(frame(name, 3));
    expect((await fast.closed).code).toBe(4429);

    const c2 = pageClaims(r.go, Date.now());
    const heavy = await authed(r, c2);
    const chunk = frame(`page:${c2.pid}`, 3, new Array(1_000_000).fill(0));
    for (let i = 0; i < 4; i++) heavy.send(chunk);
    // 4 × ~1 MB + the auth frame is still ≤ 4 MiB: pad to exactly 4 MiB, then one byte more.
    await sleep(300);
    expect(heavy.ws.readyState).toBe(heavy.ws.OPEN);
    const used = 4 * chunk.length + authFrame(`page:${c2.pid}`, makeToken(c2, r.cfg.collabTokenSecret)).length;
    const pad = frame(`page:${c2.pid}`, 3);
    const fill = MAX_BYTES_PER_MIN - used;
    heavy.send(Buffer.concat([pad, Buffer.alloc(fill - pad.length)]));
    await sleep(300);
    expect(heavy.ws.readyState).toBe(heavy.ws.OPEN);
    heavy.send(Buffer.from([0]));
    expect((await heavy.closed).code).toBe(4429);
  }, 20_000);

  test("an update over 1 MiB closes 1009 and is never applied", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const client = await authed(r, c);
    const doc = new Y.Doc();
    textIn(doc).insert(0, "x".repeat(MAX_MESSAGE_BYTES));
    const update = Y.encodeStateAsUpdate(doc);
    client.send(updateFrame(`page:${c.pid}`, update));
    expect((await client.closed).code).toBe(1009);
    await sleep(100);
    expect(serverText(r, c) ?? "").toBe("");
    expect(r.go.stores).toHaveLength(0);
  });

  test("an update that would take the state past 2 MiB is not applied; sender gets page_full; later updates from another connection are refused", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    const ta = textIn(pa.doc);
    const chunk = "a".repeat(900_000);
    ta.insert(0, chunk);
    await waitFor(() => serverText(r, a)?.length === 900_000, 5_000);
    ta.insert(ta.length, chunk);
    await waitFor(() => serverText(r, a)?.length === 1_800_000, 5_000);
    ta.insert(ta.length, chunk); // would pass 2 MiB
    await waitFor(() => pa.stateless.includes('{"type":"page_full"}'), 5_000);
    expect(serverText(r, a)?.length).toBe(1_800_000);
    // The gate refuses new updates, but saving the accepted text goes on (CR C1):
    // only Go's 413 stops the saver.
    expect(r.collab.registry.get(a.pid)!.full).toBe(false);
    // Another connection's small update is refused too.
    const fullCount = () => pb.stateless.filter((x) => x === '{"type":"page_full"}').length;
    const before = fullCount(); // pb may already know (marking full is broadcast)
    textIn(pb.doc).insert(0, "small");
    await waitFor(() => fullCount() > before, 5_000);
    await sleep(200);
    expect(serverText(r, a)?.startsWith("small")).toBe(false);
    expect(serverText(r, a)?.length).toBe(1_800_000);
    await r.collab.registry.flushAll(10_000);
    expect(r.go.text(a.pid).length).toBe(1_800_000); // Go received every accepted character
  }, 20_000);

  test("a read-only connection cannot fill a page: its updates never count toward the 2 MiB gate", async () => {
    const r = await running();
    const w = pageClaims(r.go, Date.now());
    const writer = open(r, w);
    expect(await writer.outcome).toBe("synced");
    // The writer fills ~1.2 MB: a reader's 900 KB would cross 2 MiB if it counted.
    textIn(writer.doc).insert(0, "w".repeat(600_000)); // two messages: each under the 1 MiB frame limit
    await waitFor(() => serverText(r, w)?.length === 600_000, 5_000);
    textIn(writer.doc).insert(0, "w".repeat(600_000));
    await waitFor(() => serverText(r, w)?.length === 1_200_000, 5_000);
    const reader = await authed(r, pageClaims(r.go, Date.now(), { pid: w.pid, prj: w.prj, m: "r" }));
    const d = new Y.Doc();
    textIn(d).insert(0, "r".repeat(900_000));
    reader.send(updateFrame(`page:${w.pid}`, Y.encodeStateAsUpdate(d)));
    await sleep(300);
    expect(r.collab.registry.get(w.pid)!.full).toBe(false);
    expect(serverText(r, w)?.length).toBe(1_200_000); // and Hocuspocus did not apply it either
    textIn(writer.doc).insert(0, "still writable ");
    await waitFor(() => serverText(r, w)?.startsWith("still writable ") === true);
  });

  test("a malformed update closes 4400 and leaves the document unchanged", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const good = open(r, c);
    expect(await good.outcome).toBe("synced");
    textIn(good.doc).insert(0, "intact");
    await waitFor(() => serverText(r, c) === "intact");
    const before = Y.encodeStateAsUpdate(r.collab.hocuspocus.documents.get(`page:${c.pid}`)!);
    const evil = await authed(r, pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj }));
    evil.send(updateFrame(`page:${c.pid}`, Uint8Array.from([5, 1, 2, 3]))); // 5 groups promised, bytes end
    expect((await evil.closed).code).toBe(4400);
    const evil2 = await authed(r, pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj }));
    evil2.send(frame(`page:${c.pid}`, 0, [2, 200, 1, 0])); // length prefix past the end
    expect((await evil2.closed).code).toBe(4400);
    expect(serverText(r, c)).toBe("intact");
    expect(Buffer.from(Y.encodeStateAsUpdate(r.collab.hocuspocus.documents.get(`page:${c.pid}`)!)).equals(Buffer.from(before))).toBe(true);
    // The honest connection is unaffected.
    textIn(good.doc).insert(6, "!");
    await waitFor(() => serverText(r, c) === "intact!");
  });

  test("over 300 documents or 128 MiB unsaved → new connections 4503, existing ones keep editing", async () => {
    // Small budgets, same mechanism (the real values are asserted above).
    let heap = 0;
    const r = await running(testConfig(), { limits: { maxDocs: 2, maxUnsavedBytes: 64 * 1024, maxHeapUsedBytes: 100 }, heapUsed: () => heap });
    const d1 = pageClaims(r.go, Date.now());
    const d2 = pageClaims(r.go, Date.now());
    const p1 = open(r, d1);
    const p2 = open(r, d2);
    expect(await p1.outcome).toBe("synced");
    expect(await p2.outcome).toBe("synced");
    // A third document: refused 4503.
    const p3 = open(r, pageClaims(r.go, Date.now()));
    expect(await p3.outcome).toEqual({ failed: "4503" });
    await waitFor(() => p3.closeCodes.includes(4503));
    // Joining a document already in memory is still fine.
    expect(await open(r, pageClaims(r.go, Date.now(), { pid: d1.pid, prj: d1.prj })).outcome).toBe("synced");
    // A retained (unloaded but unsaved) document still counts.
    r.go.storeDown = true;
    textIn(p2.doc).insert(0, "unsaved");
    await waitFor(() => serverText(r, d2) === "unsaved");
    p2.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 1, 5_000);
    expect(r.collab.registry.size).toBe(2);
    expect(await open(r, pageClaims(r.go, Date.now())).outcome).toEqual({ failed: "4503" });
    // Unsaved bytes over the budget: every new connection is refused, existing ones keep editing.
    textIn(p1.doc).insert(0, "y".repeat(70 * 1024));
    await waitFor(() => serverText(r, d1)?.length === 70 * 1024, 5_000);
    expect(await open(r, pageClaims(r.go, Date.now(), { pid: d1.pid, prj: d1.prj })).outcome).toEqual({ failed: "4503" });
    textIn(p1.doc).insert(0, "still editing ");
    await waitFor(() => serverText(r, d1)?.startsWith("still editing ") === true);
    // The process is still up and recovers once the api is back.
    r.go.storeDown = false;
    await r.collab.registry.flushAll(5_000);
    await waitFor(() => r.collab.registry.size === 1);
    expect(await open(r, pageClaims(r.go, Date.now(), { pid: d1.pid, prj: d1.prj })).outcome).toBe("synced");
    // The heap gate (plan addition): over budget → 4503.
    heap = 101;
    expect(await open(r, pageClaims(r.go, Date.now(), { pid: d1.pid, prj: d1.prj })).outcome).toEqual({ failed: "4503" });
  }, 30_000);
});
