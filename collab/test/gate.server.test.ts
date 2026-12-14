import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { authedRaw, claims, connectProvider, makeToken, pageClaims, sleep, startCollab, testConfig, updateFrame, waitFor, type RawClient, type Running, type TestClaims, type TestProvider } from "./helpers.js";
import type { CollabDeps } from "../src/server.js";
import { CLOSE_UPDATE, MAX_DOC_STATE_BYTES } from "../src/limits.js";
import { attacks, deletion, sameOrigin } from "./attacks.js";
import { chars, copyOf, docOf, edit, el, json, misfit, p, page, pageText, textIn, txt } from "./ydoc.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function running(deps: Partial<CollabDeps> = {}): Promise<Running> {
  const r = await startCollab(testConfig(), deps);
  cleanups.push(() => r.collab.shutdown(0));
  return r;
}
function open(r: Running, c: TestClaims): TestProvider {
  const t = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
  cleanups.push(() => t.destroy());
  return t;
}
/** A page whose stored state is `doc`. */
function pageWith(r: Running, doc: Y.Doc): TestClaims {
  const c = pageClaims(r.go, Date.now());
  Object.assign(r.go.pages.get(c.pid)!, { state: Y.encodeStateAsUpdate(doc), rev: 1 });
  return c;
}
const also = (r: Running, c: TestClaims, o: Partial<TestClaims> = {}) => pageClaims(r.go, Date.now(), { pid: c.pid, prj: c.prj, ...o });
const serverDoc = (r: Running, c: TestClaims) => r.collab.hocuspocus.documents.get(`page:${c.pid}`)!;
const stored = (r: Running, c: TestClaims) => {
  const d = new Y.Doc();
  Y.applyUpdate(d, r.go.pages.get(c.pid)!.state);
  return d;
};
async function raw(r: Running, c: TestClaims): Promise<RawClient & { update(u: Uint8Array): void; code: number }> {
  const before = new Set(serverDoc(r, c)?.getConnections());
  const client = await authedRaw(r.url, c, r.cfg.collabTokenSecret);
  cleanups.push(() => client.ws.terminate());
  await waitFor(() => serverDoc(r, c)?.getConnections().some((x) => !before.has(x)) ?? false);
  const out = Object.assign(client, { update: (u: Uint8Array) => client.send(updateFrame(`page:${c.pid}`, u)), code: 0 });
  void client.closed.then((x) => (out.code = x.code));
  return out;
}
/** The longest time the event loop stood still, measured while `work` runs. */
async function longestPause(work: () => Promise<unknown>): Promise<number> {
  let worst = 0;
  let last = performance.now();
  const beat = () => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  };
  const timer = setInterval(beat, 5);
  await work();
  await sleep(20);
  beat();
  clearInterval(timer);
  return worst;
}
const HELLO = () => docOf(p(txt("hello")));

describe("the gate in the running server", () => {
  test("every hostile update closes its sender and reaches nobody; a colleague's text is stored afterwards", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    let seen = 0;
    anna.doc.on("update", (_u: Uint8Array, origin: unknown) => (seen += origin === anna.provider ? 1 : 0));
    const base = copyOf(serverDoc(r, c));
    const before = Y.encodeStateAsUpdate(serverDoc(r, c));
    for (const [what, make, schema] of attacks()) {
      const evil = await raw(r, also(r, c));
      evil.update(make(copyOf(base)));
      const { code, reason } = await evil.closed;
      expect({ code, reason }, what).toEqual(schema ? CLOSE_UPDATE.schema : CLOSE_UPDATE.hostile);
      expect(Y.encodeStateAsUpdate(serverDoc(r, c)), what).toEqual(before);
    }
    expect(seen).toBe(0);
    textIn(anna.doc).insert(5, " Anna");
    await waitFor(() => pageText(stored(r, c)) === "hello Anna", 10_000);
    expect(anna.closeCodes).toEqual([]);
  }, 60_000);

  test("AppSec 1: a struct that would have to wait (a circle, a missing part behind a known one) never does, and the page stays up", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    const broken = serverDoc(r, c);
    for (const what of ["a circle through a right neighbour", "a known change that names a later one of its own", "a known change that continues somewhere else"]) {
      const make = attacks().find(([name]) => name === what)![1];
      const evil = await raw(r, also(r, c));
      evil.update(make(copyOf(broken)));
      expect((await evil.closed).code, what).toBe(4400);
    }
    expect([broken.store.pendingStructs, broken.store.pendingDs]).toEqual([null, null]);
    expect(serverDoc(r, c)).toBe(broken);
    expect(anna.closeCodes).toEqual([]);
  });

  test("AppSec 3: a few messages that touch thousands of children in front of 60,000 deleted ones do not stop the event loop", async () => {
    const r = await running();
    // A quote with 60,000 deleted and 8,000 live children.
    const doc = new Y.Doc();
    const quote = el("blockquote");
    const live = Array.from({ length: 8_000 }, () => p());
    edit(doc, (root) => root.push([quote]));
    edit(doc, () => quote.push(live));
    edit(doc, () => {
      for (let i = 0; i < 60_000; i++) quote.insert(0, [p()]);
    });
    edit(doc, () => quote.delete(0, 60_000));
    const c = pageWith(r, doc);
    const anna = open(r, also(r, c));
    expect(await anna.outcome).toBe("synced");
    const evil = await raw(r, c);
    const pause = await longestPause(async () => {
      for (let round = 0; round < 3; round++) evil.update(edit(doc, () => live.forEach((x) => x.setAttribute("a", String(round)))));
      await waitFor(() => live[0]!.getAttribute("a") === "2" && ((page(serverDoc(r, c)).get(0) as Y.XmlElement).get(0) as Y.XmlElement).getAttribute("a") === "2", 20_000);
    });
    expect(pause).toBeLessThan(1_500);
  }, 60_000);

  test("28 KB that would keep Yjs itself busy for 14 s is cut off: the page comes back from Go, the colleague's unsaved text with it", async () => {
    const r = await running({ limits: { updateMs: 1_000 } });
    const doc = new Y.Doc();
    doc.clientID = 5;
    edit(doc, (root) => root.push([p(txt("top"))]));
    const first = page(doc).get(0) as Y.XmlElement;
    const run = copyOf(doc);
    run.clientID = 1; // lower than the attacker's: each of his nodes walks past all of these
    Y.applyUpdate(doc, edit(run, (root) => root.push(Array.from({ length: 20_000 }, () => p()))));
    const c = pageWith(r, doc);
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    textIn(anna.doc).insert(3, " Anna");
    await waitFor(() => pageText(serverDoc(r, c)) === "top Anna");
    const his = also(r, c);
    const evil = await raw(r, his);
    const bytes = sameOrigin(first._item!.id, 2_000);
    expect(bytes.byteLength).toBeLessThan(30_000);
    const broken = serverDoc(r, c);
    const pause = await longestPause(async () => {
      evil.update(bytes);
      expect((await evil.closed).code).toBe(4429);
    });
    expect(pause).toBeLessThan(2_500);
    await waitFor(() => anna.closeCodes.includes(4503));
    expect(r.collab.hocuspocus.documents.get(`page:${c.pid}`)).not.toBe(broken);

    // Anna's tab still has her text and sends it again.
    const back = open(r, also(r, c));
    expect(await back.outcome).toBe("synced");
    Y.applyUpdate(back.doc, Y.encodeStateAsUpdate(anna.doc));
    await waitFor(() => pageText(stored(r, c)) === "top Anna", 10_000);
    // The attacker's next socket is closed before any work is done.
    const again = await raw(r, also(r, c, { uid: his.uid }));
    again.update(bytes);
    expect((await again.closed).code).toBe(4429);
    expect(serverDoc(r, c)).toBeDefined();
  }, 60_000);

  test("a page that is thrown away keeps what was accepted and not stored yet, also when its writer has left", async () => {
    const r = await running({ limits: { updateMs: 1_000 } });
    const doc = new Y.Doc();
    doc.clientID = 5;
    edit(doc, (root) => root.push([p(txt("top"))]));
    const first = page(doc).get(0) as Y.XmlElement;
    const run = copyOf(doc);
    run.clientID = 1;
    Y.applyUpdate(doc, edit(run, (root) => root.push(Array.from({ length: 20_000 }, () => p()))));
    const c = pageWith(r, doc);
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    const evil = await raw(r, also(r, c));
    r.go.storeDown = true;
    textIn(anna.doc).insert(3, " Anna");
    await waitFor(() => pageText(serverDoc(r, c)) === "top Anna");
    anna.destroy();
    await waitFor(() => serverDoc(r, c).getConnectionsCount() === 1);
    evil.update(sameOrigin(first._item!.id, 2_000));
    expect((await evil.closed).code).toBe(4429);
    r.go.storeDown = false;
    const budi = open(r, also(r, c));
    expect(await budi.outcome).toBe("synced");
    await waitFor(() => pageText(budi.doc) === "top Anna");
    await waitFor(() => pageText(stored(r, c)) === "top Anna", 15_000);
  }, 60_000);

  test("one deletion of a few bytes that takes a large part of the page along is timed like a large update", async () => {
    const r = await running({ limits: { updateMs: 1 } });
    const c = pageWith(r, docOf(el("blockquote", {}, ...Array.from({ length: 20_000 }, () => p(txt("x"))))));
    const evil = await raw(r, c);
    const quote = (page(serverDoc(r, c)).get(0) as Y.XmlElement)._item!.id;
    evil.update(deletion(quote));
    expect((await evil.closed).code).toBe(4429);
  }, 30_000);

  test("AppSec 4: a million text nodes at the root leave nothing behind in memory", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    const size = Y.encodeStateAsUpdate(serverDoc(r, c)).byteLength;
    for (let round = 0; round < 12; round++) {
      const evil = await raw(r, also(r, c));
      evil.update(edit(copyOf(serverDoc(r, c)), (root) => root.push(Array.from({ length: 80_000 }, () => new Y.XmlText() as unknown as Y.XmlElement))));
      expect((await evil.closed).code).toBe(4400);
    }
    expect(Y.encodeStateAsUpdate(serverDoc(r, c)).byteLength).toBe(size);
    expect(serverDoc(r, c).store.clients.size).toBe(1);
  }, 60_000);

  test("what the repair adds counts too: 2 MiB stay 2 MiB when tens of thousands of empty quotes are sent", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const client = await raw(r, c);
    const tab = copyOf(serverDoc(r, c));
    const quotes = () => edit(tab, (root) => root.push(Array.from({ length: 27_000 }, () => el("blockquote"))));
    client.update(quotes());
    await waitFor(() => page(serverDoc(r, c)).length === 27_001, 20_000);
    client.update(quotes());
    await waitFor(() => client.received.some((b) => b.includes('"page_full"')) || page(serverDoc(r, c)).length === 54_001, 20_000);
    expect(Y.encodeStateAsUpdate(serverDoc(r, c)).byteLength).toBeLessThanOrEqual(MAX_DOC_STATE_BYTES);
    expect(misfit(serverDoc(r, c))).toBeNull();
    expect(client.code).toBe(0);
  }, 60_000);

  test("a change that arrives before the part it builds on waits for it, and is confirmed once applied", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const client = await raw(r, c);
    const tab = copyOf(serverDoc(r, c));
    const offline = edit(tab, () => textIn(tab).insert(5, " offline"));
    const live = [" and", " live"].map((s) => edit(tab, () => textIn(tab).insert(textIn(tab).length, s)));
    live.forEach((u) => client.update(u));
    await sleep(100);
    expect(pageText(serverDoc(r, c))).toBe("hello");
    expect(serverDoc(r, c).store.pendingStructs).toBeNull();
    const acks = () => client.received.filter((b) => b.at(-2) === 8).length; // SyncStatus
    expect(acks()).toBe(0);
    client.update(offline);
    await waitFor(() => pageText(serverDoc(r, c)) === "hello offline and live");
    await waitFor(() => acks() === 3);
    expect(client.code).toBe(0);
  });

  test("a part that never comes: after the time limit, or too much waiting, the socket is closed 4409 resync", async () => {
    const r = await running({ limits: { gapMs: 300, gapMessages: 3 } });
    const c = pageWith(r, HELLO());
    const late = () => {
      const tab = copyOf(serverDoc(r, c));
      edit(tab, () => textIn(tab).insert(5, "?")); // lost
      return () => edit(tab, () => textIn(tab).insert(textIn(tab).length, "x"));
    };
    const one = await raw(r, c);
    one.update(late()());
    expect(await one.closed).toEqual({ code: 4409, reason: "resync" });
    const many = await raw(r, also(r, c));
    const next = late();
    const start = Date.now();
    for (let i = 0; i < 4; i++) many.update(next());
    expect(await many.closed).toEqual({ code: 4409, reason: "resync" });
    expect(Date.now() - start).toBeLessThan(250);
    expect(pageText(serverDoc(r, c) ?? stored(r, c))).toBe("hello");
  });

  test("a failed apply closes the page for everybody (4503) and the next load starts from Go, never from the broken document", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    const budi = await raw(r, also(r, c));
    const broken = serverDoc(r, c);
    broken.once("beforeObserverCalls", () => {
      throw new Error("a bug in Yjs");
    });
    budi.update(edit(copyOf(broken), (root) => root.push([p(txt("half applied"))])));
    expect((await budi.closed).code).toBe(4503);
    await waitFor(() => anna.closeCodes.includes(4503));
    const back = open(r, also(r, c));
    expect(await back.outcome).toBe("synced");
    expect(pageText(back.doc)).toBe("hello");
    expect(serverDoc(r, c)).not.toBe(broken);
    textIn(back.doc).insert(5, " again");
    await waitFor(() => pageText(stored(r, c)) === "hello again", 10_000);
  }, 20_000);

  test("the time an update takes counts for the person, across sockets, also before anything is decoded", async () => {
    const r = await running({ limits: { workMsPerMin: 0.001 } });
    const c = pageWith(r, HELLO());
    const one = await raw(r, c);
    one.update(edit(copyOf(serverDoc(r, c)), (root) => root.push([p(txt("first"))])));
    await waitFor(() => chars(serverDoc(r, c)) === "hellofirst");
    const two = await raw(r, also(r, c, { uid: c.uid }));
    two.update(edit(copyOf(serverDoc(r, c)), (root) => root.push([p(txt("second"))])));
    expect((await two.closed).code).toBe(4429);
    const other = await raw(r, also(r, c));
    other.update(edit(copyOf(serverDoc(r, c)), (root) => root.push([p(txt("third"))])));
    await waitFor(() => chars(serverDoc(r, c)) === "hellofirstthird");
  });
});

describe("what honest people cause", () => {
  test("two people each delete the other paragraph: the empty page gets a new one in the same message", async () => {
    const r = await running();
    const c = pageWith(r, docOf(p(txt("a")), p(txt("b"))));
    const [anna, budi] = [open(r, c), open(r, also(r, c))];
    await Promise.all([anna.outcome, budi.outcome]);
    const watcher = open(r, also(r, c));
    await watcher.outcome;
    const lengths: number[] = [];
    watcher.doc.on("update", () => lengths.push(page(watcher.doc).length));
    page(anna.doc).delete(0, 1);
    page(budi.doc).delete(1, 1);
    for (const t of [anna, budi, watcher]) await waitFor(() => JSON.stringify(json(t.doc)) === JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }));
    expect(lengths).not.toContain(0);
  });

  test("a newer version's page becomes text when it is loaded, is not stored by that alone, and stays the same after a restart", async () => {
    const start = docOf(p(txt("top")), el("callout", { tone: "warn" }, p(txt("one")), p(txt("two"))), p(txt("end")));
    const r = await running();
    const c = pageWith(r, start);
    const reader = open(r, { ...c, m: "r" });
    expect(await reader.outcome).toBe("synced");
    expect(misfit(reader.doc)).toBeNull();
    expect(json(reader.doc).content!.map((n) => n.content?.[0]?.text)).toEqual(["top", "one", "two", "end"]);
    await sleep(100);
    expect(r.collab.registry.dirtyCount()).toBe(0);
    expect(r.go.stores).toHaveLength(0);
    // Another process, and a tab that has the first one's result.
    const second = await running();
    const c2 = pageWith(second, start);
    const tab = open(second, c2);
    Y.applyUpdate(tab.doc, Y.encodeStateAsUpdate(reader.doc));
    expect(await tab.outcome).toBe("synced");
    await sleep(100);
    expect(chars(serverDoc(second, c2))).toBe("toponetwoend");
  });

  test("a stored page that nests thousands deep (it never comes from collab) is not opened: 4503, nothing crashes", async () => {
    const r = await running();
    const doc = new Y.Doc();
    edit(doc, (root) => {
      let into = root;
      for (let i = 0; i < 5_000; i++) {
        const e = el("blockquote");
        into.insert(0, [e]);
        into = e;
      }
    });
    const t = open(r, pageWith(r, doc));
    expect(await t.outcome).toEqual({ failed: "4503" });
    await waitFor(() => t.closeCodes.includes(4503));
    expect(await open(r, pageWith(r, HELLO())).outcome).toBe("synced");
  });
});

describe("saving and refused loads", () => {
  const savedIn = (t: TestProvider) => t.stateless.filter((m) => m.includes('"saved"'));

  test("who connects while nothing is unsaved hears `saved` with the current rev, after its changes are confirmed", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    await waitFor(() => savedIn(anna).length === 1);
    expect(savedIn(anna)).toEqual(['{"type":"saved","content_rev":1}']);
    expect(anna.provider.unsyncedChanges).toBe(0);
    // Typed and stored, the answer lost with the connection: the tab that comes back hears it.
    textIn(anna.doc).insert(5, "!");
    await waitFor(() => pageText(stored(r, c)) === "hello!", 10_000);
    const back = open(r, also(r, c));
    let unsynced = -1;
    back.provider.on("stateless", () => (unsynced = back.provider.unsyncedChanges));
    Y.applyUpdate(back.doc, Y.encodeStateAsUpdate(anna.doc));
    await waitFor(() => savedIn(back).length === 1);
    expect(savedIn(back)).toEqual(['{"type":"saved","content_rev":2}']);
    expect(unsynced).toBe(0);
    // A reader has nothing to save.
    const reader = open(r, also(r, c, { m: "r" }));
    expect(await reader.outcome).toBe("synced");
    await sleep(100);
    expect(savedIn(reader)).toEqual([]);
  }, 20_000);

  test("`saved` on connecting is never early: not with changes of one's own or of a colleague on the way, not on a page that cannot be stored", async () => {
    const r = await running();
    const c = pageWith(r, HELLO());
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    await waitFor(() => savedIn(anna).length === 1);
    const release = r.go.hold();
    textIn(anna.doc).insert(5, "!");
    await waitFor(() => pageText(serverDoc(r, c)) === "hello!");
    const budi = open(r, also(r, c)); // a colleague's change is unsaved
    expect(await budi.outcome).toBe("synced");
    const late = open(r, also(r, c)); // it brings one of its own
    Y.applyUpdate(late.doc, Y.encodeStateAsUpdate(anna.doc));
    textIn(late.doc).insert(0, "?");
    expect(await late.outcome).toBe("synced");
    await waitFor(() => r.go.stores.length > 0, 10_000);
    await sleep(100);
    expect([...savedIn(budi), ...savedIn(late)]).toEqual([]);
    release();
    await waitFor(() => savedIn(budi).length > 0 && savedIn(late).length > 0, 10_000);
    expect(pageText(stored(r, c))).toBe("?hello!");

    r.go.storeScript = [{ kind: "too_large" }];
    textIn(anna.doc).insert(0, "more");
    await waitFor(() => r.collab.registry.get(c.pid)!.full, 10_000);
    const after = open(r, also(r, c));
    expect(await after.outcome).toBe("synced");
    await sleep(100);
    expect(savedIn(after)).toEqual([]);
  }, 40_000);

  test("a page Go refuses (422) is kept when the last person leaves, and stored after the next change", async () => {
    const r = await running();
    const c = pageWith(r, docOf(p(txt("a"))));
    r.go.storeScript = Array.from({ length: 4 }, () => ({ kind: "rejected" as const }));
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    textIn(anna.doc).insert(1, "bc");
    await waitFor(() => anna.stateless.includes('{"type":"save_rejected"}'), 5_000);
    anna.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.collab.registry.dirtyCount()).toBe(1);
    const budi = open(r, also(r, c));
    expect(await budi.outcome).toBe("synced");
    await waitFor(() => chars(budi.doc) === "abc");
    r.go.storeScript = [];
    textIn(budi.doc).insert(3, "d");
    await waitFor(() => chars(stored(r, c)) === "abcd", 10_000);
    expect(r.collab.registry.dirtyCount()).toBe(0);
  }, 20_000);

  test("a refusal during load closes the socket with its code, for everybody who was waiting", async () => {
    const r = await running();
    r.go.checkMode = () => "write"; // it changed after the connect check
    for (const [code, prepare] of [
      [4404, (c: TestClaims) => (r.go.pages.get(c.pid)!.grant = false)],
      [4404, (c: TestClaims) => r.go.pages.delete(c.pid)],
      [4410, (c: TestClaims) => (r.go.pages.get(c.pid)!.deleted = true)],
      [4401, (c: TestClaims) => (r.go.pages.get(c.pid)!.projectId = claims(0).prj)],
      [4503, () => (r.go.loadScript = [{ kind: "unavailable", status: 503 }])],
    ] as const) {
      const both = [pageClaims(r.go, Date.now())];
      both.push(also(r, both[0]!));
      prepare(both[0]!);
      const release = r.go.holdLoads();
      const two = both.map((c) => open(r, c));
      await sleep(50);
      release();
      for (const t of two) {
        expect(await t.outcome).toEqual({ failed: String(code) });
        await waitFor(() => t.closeCodes.length > 0);
        expect(t.closeCodes[0]).toBe(code);
      }
      expect(r.collab.hocuspocus.documents.size).toBe(0);
      expect(r.collab.registry.size).toBe(0);
    }
  });
});
