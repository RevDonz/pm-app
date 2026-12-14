import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { DocRegistry } from "../src/registry.js";
import { DB_ORIGIN, DocSaver } from "../src/saver.js";
import { FakeGo, textOf } from "./fakeApi.js";
import {
  claims,
  connectProvider,
  makeToken,
  pageClaims,
  startCollab,
  waitFor,
  type Running,
  type TestClaims,
  type TestProvider,
  captureLogs,
} from "./helpers.js";
import { pageText, textIn } from "./ydoc.js";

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

/** A fresh token (new jti) for the same page, user and session. */
function again(c: TestClaims): TestClaims {
  return { ...claims(Date.now()), pid: c.pid, prj: c.prj, uid: c.uid, sid: c.sid, m: c.m };
}

describe("collab load and save through the api", () => {
  test("load: X-Page-Project ≠ token prj → 4401; load 403/404 → 4404", async () => {
    const r = await running();
    // The page exists, in another project than the token says.
    const real = r.go.addPage({ text: "secret" });
    const wrongPrj = claims(Date.now(), { pid: real.pageId }); // prj is random
    const p1 = open(r, wrongPrj);
    expect(await p1.outcome).toEqual({ failed: "4401" });
    expect(pageText(p1.doc)).toBe(""); // nothing of the page reached the client

    // Go said yes to the connect check, then changed its mind before the load
    // (otherwise the check already refuses: connect.test).
    r.go.checkMode = () => "write";
    const noGrant = pageClaims(r.go, Date.now());
    r.go.pages.get(noGrant.pid)!.grant = false;
    expect(await open(r, noGrant).outcome).toEqual({ failed: "4404" });

    const missing = claims(Date.now()); // not in the api at all
    expect(await open(r, missing).outcome).toEqual({ failed: "4404" });

    const deleted = pageClaims(r.go, Date.now());
    r.go.pages.get(deleted.pid)!.deleted = true;
    expect(await open(r, deleted).outcome).toEqual({ failed: "4410" });

    // The api unreachable and nothing retained: busy, try again.
    const down = pageClaims(r.go, Date.now());
    r.go.down = true;
    expect(await open(r, down).outcome).toEqual({ failed: "4503" });
    r.go.down = false;
    r.go.checkMode = null;

    // None of them left a document or a saver behind.
    expect(r.collab.hocuspocus.documents.size).toBe(0);
    expect(r.collab.registry.size).toBe(0);

    // The control: the right project loads the DB state.
    const ok = claims(Date.now(), { pid: real.pageId, prj: real.projectId });
    const p2 = open(r, ok);
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => pageText(p2.doc) === "secret");
  });

  test("200 → saved {content_rev} to every connection of the document", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj, m: "r" });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    textIn(pa.doc).insert(0, "hello");
    await waitFor(() => r.go.stores.length === 1, 5_000); // after the 2 s debounce
    for (const p of [pa, pb]) await waitFor(() => p.stateless.includes('{"type":"saved","content_rev":1}'));
    expect(r.go.text(a.pid)).toBe("hello");
    expect(r.go.stores[0]!.req).toMatchObject({ pageId: a.pid, baseRev: 0, editorIds: [a.uid], lastEditorId: a.uid });
    // content is yDocToProsemirrorJSON(doc, "default") of the state at the attempt's start.
    expect(r.go.stores[0]!.req.content).toEqual({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }] });
  });

  test("a 409 merge on a live document reaches every client and attributes only the editor", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    r.go.storeFromElsewhere(a.pid, (d) => textIn(d).insert(0, "elsewhere ")); // another process, rev 1
    textIn(pa.doc).insert(0, "mine");
    await waitFor(() => r.go.stores.some((s) => s.outcome?.kind === "ok"), 5_000);
    expect(r.go.stores.map((s) => [s.outcome?.kind, s.req.editorIds, s.req.lastEditorId])).toEqual([
      ["stale", [a.uid], a.uid],
      ["ok", [a.uid], a.uid],
    ]);
    // The DB merge was broadcast: both clients converge on both sides' text.
    for (const p of [pa, pb]) {
      await waitFor(() => /elsewhere/.test(pageText(p.doc)) && /mine/.test(pageText(p.doc)));
    }
    expect(r.go.text(a.pid)).toBe(pageText(pa.doc));
    // Nothing more to store: the merge itself is not an unsaved change.
    await new Promise((res) => setTimeout(res, 2_500));
    expect(r.go.stores).toHaveLength(2);
    expect(r.go.violations).toEqual([]);
  });

  test("a retained copy stored and dropped while the next load is in flight still reaches the new connection, once", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p1 = open(r, c);
    expect(await p1.outcome).toBe("synced");
    r.go.storeDown = true;
    textIn(p1.doc).insert(0, "unsaved words");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`)) === "unsaved words");
    p1.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.collab.registry.retainedDoc(c.pid)).not.toBeNull();

    // The next load reads the DB *before* the retained store lands, and answers after it.
    const release = r.go.holdLoads();
    const p2 = open(r, again(c));
    await waitFor(() => r.go.loads.length === 2);
    r.go.storeDown = false;
    await r.collab.registry.flushAll(5_000);
    await waitFor(() => r.collab.registry.size === 0); // stored and dropped meanwhile
    expect(r.go.text(c.pid)).toBe("unsaved words");
    release();
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => pageText(p2.doc) === "unsaved words");
    await new Promise((res) => setTimeout(res, 300));
    expect(pageText(p2.doc)).toBe("unsaved words"); // once, not duplicated
    expect(r.go.violations).toEqual([]);
  });

  test("403 no_grant on store keeps the page retained, and a new load with a fresh grant stores it at once", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p1 = open(r, c);
    expect(await p1.outcome).toBe("synced");
    r.go.pages.get(c.pid)!.grant = false; // e.g. the session ended while a save was pending
    textIn(p1.doc).insert(0, "written before logout");
    await waitFor(() => r.go.stores.some((x) => x.outcome?.kind === "no_grant"), 5_000);
    expect(p1.stateless).not.toContain('{"type":"save_rejected"}');
    p1.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.collab.registry.dirtyCount()).toBe(1); // retained, sleeping 60 s before the next try

    r.go.pages.get(c.pid)!.grant = true; // the user logs in again: collab-token upserts a grant
    const started = Date.now();
    const p2 = open(r, again(c));
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => r.go.text(c.pid) === "written before logout", 5_000);
    expect(Date.now() - started).toBeLessThan(5_000); // takeOver woke the saver; no 60 s wait
    expect(r.go.stores.filter((x) => x.outcome?.kind === "ok").at(-1)!.req.editorIds).toEqual([c.uid]);
  });

  test("a load with an empty state (rev 0 or a restored backup) still takes its content_rev", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const page = r.go.pages.get(c.pid)!;
    page.state = new Uint8Array();
    page.rev = 5;
    const p = open(r, c);
    expect(await p.outcome).toBe("synced");
    textIn(p.doc).insert(0, "x");
    await waitFor(() => r.go.stores.length === 1, 5_000);
    expect(r.go.stores[0]!.req.baseRev).toBe(5);
    expect(r.go.stores[0]!.outcome?.kind).toBe("ok");
  });

  test("afterUnloadDocument without a stash never drops a dirty saver: it is retained from the saver's own document", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p = open(r, c);
    expect(await p.outcome).toBe("synced");
    r.go.storeDown = true;
    textIn(p.doc).insert(0, "no stash");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`)) === "no stash");
    // afterUnloadDocument with no beforeUnloadDocument stash (e.g. cleared by a racing connect).
    await r.collab.hocuspocus.hooks("afterUnloadDocument", { instance: r.collab.hocuspocus, documentName: `page:${c.pid}` });
    expect(pageText(r.collab.registry.retainedDoc(c.pid))).toBe("no stash");
    expect(r.collab.registry.dirtyCount()).toBe(1);
    p.destroy();
    r.go.storeDown = false;
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toBe("no stash");
  });

  test("410 → connections closed 4410, document dropped without saving", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    r.go.pages.get(a.pid)!.deleted = true;
    textIn(pa.doc).insert(0, "too late");
    await waitFor(() => pa.closeCodes.includes(4410) && pb.closeCodes.includes(4410), 5_000);
    await waitFor(() => r.collab.hocuspocus.documents.size === 0);
    expect(r.collab.registry.size).toBe(0); // dropped, not retained
    expect(r.go.stores).toHaveLength(1); // the one refused store, nothing after
    expect(r.go.stores[0]!.outcome).toEqual({ kind: "gone" });
  });

  test("not unloaded while unsaved: last connection closes with the api down; a new connection gets the unsaved text; it is stored once the api is back", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p1 = open(r, c);
    expect(await p1.outcome).toBe("synced");
    r.go.down = true;
    textIn(p1.doc).insert(0, "unsaved words");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`)) === "unsaved words");
    p1.destroy(); // the last connection closes while the api is down
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000); // Hocuspocus unloaded it …
    expect(r.collab.registry.dirtyCount()).toBe(1); // … the registry kept it
    expect(r.collab.registry.unsavedBytes()).toBeGreaterThan(0);

    // A new connection (fresh token), api still down: it gets the unsaved text from memory.
    const p2 = open(r, again(c));
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => pageText(p2.doc) === "unsaved words");
    // The api is back: it is stored, with the original author attributed.
    r.go.down = false;
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toBe("unsaved words");
    const ok = r.go.stores.filter((s) => s.outcome?.kind === "ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]!.req.editorIds).toEqual([c.uid]);
    expect(r.collab.registry.dirtyCount()).toBe(0);
    expect(r.go.violations).toEqual([]);

    // Retained, then stored with nobody connected: the registry lets it go.
    r.go.down = true;
    textIn(p2.doc).insert(0, "more ");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`)) === "more unsaved words");
    p2.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.collab.registry.size).toBe(1);
    r.go.down = false;
    await r.collab.registry.flushAll(5_000);
    await waitFor(() => r.collab.registry.size === 0);
    expect(r.go.text(c.pid)).toBe("more unsaved words");
  });

  test("a retained document is merged with newer DB state on the next load, and a wrong project still gets 4401", async () => {
    const r = await running();
    const c = pageClaims(r.go, Date.now());
    const p1 = open(r, c);
    expect(await p1.outcome).toBe("synced");
    r.go.down = true;
    textIn(p1.doc).insert(0, "mine ");
    await waitFor(() => pageText(r.collab.hocuspocus.documents.get(`page:${c.pid}`))?.length === 5);
    p1.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    // Another process stored meanwhile; the api comes back.
    r.go.storeFromElsewhere(c.pid, (d) => textIn(d).insert(0, "theirs "));
    r.go.down = false;
    // A token for another project is refused even though the page is retained here.
    const intruder = { ...again(c), prj: claims(Date.now()).prj };
    expect(await open(r, intruder).outcome).toEqual({ failed: "4401" });
    r.go.down = true;
    const intruder2 = { ...again(c), prj: claims(Date.now()).prj };
    expect(await open(r, intruder2).outcome).toEqual({ failed: "4401" });
    r.go.down = false;
    // The rightful reconnect sees both sides; the save goes through 409-free with max(base_rev).
    const p2 = open(r, again(c));
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => /theirs/.test(pageText(p2.doc)) && /mine/.test(pageText(p2.doc)));
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toContain("theirs");
    expect(r.go.text(c.pid)).toContain("mine");
    expect(r.go.violations).toEqual([]);
  });
});

describe("DocRegistry", () => {
  function saverOn(go: FakeGo, pageId: string, doc = new Y.Doc(), sleep: (ms: number) => Promise<void> = async () => {}) {
    Y.applyUpdate(doc, go.pages.get(pageId)!.state, DB_ORIGIN);
    const saver = new DocSaver({ pageId, doc, api: go, broadcast: () => {}, close: () => {}, sleep });
    saver.baseRev = go.pages.get(pageId)!.rev;
    return { doc, saver };
  }

  test("takeOver merges the retained state into the new document and hands the saver over; dropIfClean drops only clean entries", async () => {
    const go = new FakeGo();
    const { pageId, projectId } = go.addPage({ text: "a" });
    const reg = new DocRegistry();
    const { doc, saver } = saverOn(go, pageId);
    reg.track(pageId, saver, projectId);
    go.down = true;
    textIn(doc).insert(1, "b");
    saver.markDirty();
    reg.retain(pageId, doc, saver);
    doc.destroy(); // Hocuspocus destroys its document after unload
    expect(reg.dirtyCount()).toBe(1);
    reg.dropIfClean(pageId);
    expect(reg.size).toBe(1); // dirty: kept

    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, go.pages.get(pageId)!.state, DB_ORIGIN);
    expect(reg.takeOver(pageId, fresh)).toBe(saver);
    expect(pageText(fresh)).toBe("ab");
    expect(reg.takeOver(pageId, new Y.Doc())).toBeNull(); // not retained any more
    textIn(fresh).insert(2, "c"); // the saver follows the new document
    go.down = false;
    await saver.flush();
    expect(go.text(pageId)).toBe("abc");
    reg.retain(pageId, fresh, saver);
    reg.dropIfClean(pageId);
    expect(reg.size).toBe(0);
  });

  test("a page Go keeps refusing (422) is given up after the time limit, with an error in the log; one that only waits for Go is not", async () => {
    const go = new FakeGo();
    const reg = new DocRegistry(60);
    const { lines, restore } = captureLogs();
    try {
      const [refused, waiting] = [go.addPage({ text: "a" }), go.addPage({ text: "a" })];
      go.storeScript = [{ kind: "rejected" }, { kind: "rejected" }];
      for (const page of [refused, waiting]) {
        // A sleep that lets timers run: the one that waits for Go tries for ever.
        const { doc, saver } = saverOn(go, page.pageId, new Y.Doc(), () => new Promise((r) => setTimeout(r, 10)));
        reg.track(page.pageId, saver, page.projectId);
        textIn(doc).insert(1, "b");
        saver.markDirty();
        await waitFor(() => saver.rejected || saver.backingOff);
        reg.retain(page.pageId, doc, saver);
        go.storeScript = [];
        go.down = true;
      }
      expect(reg.dirtyCount()).toBe(2);
      await waitFor(() => reg.size === 1);
      await new Promise((r) => setTimeout(r, 150));
      expect(reg.pageIds()).toEqual([waiting.pageId]);
      const said = lines.filter((l) => l.includes("gave up a page that the api refuses"));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(refused.pageId);
    } finally {
      restore();
      for (const id of reg.pageIds()) reg.drop(id);
    }
  });

  test("takeOver wakes a retained saver that sleeps in backoff", async () => {
    const go = new FakeGo();
    const { pageId, projectId } = go.addPage();
    const reg = new DocRegistry();
    const doc = new Y.Doc();
    const saver = new DocSaver({ pageId, doc, api: go, broadcast: () => {}, close: () => {}, sleep: () => new Promise<void>(() => {}) });
    reg.track(pageId, saver, projectId);
    go.storeDown = true;
    textIn(doc).insert(0, "zz");
    saver.markDirty();
    await go.storesReached(1);
    await new Promise((r) => setTimeout(r, 10)); // now sleeping (forever, on its own)
    reg.retain(pageId, doc, saver);
    go.storeDown = false;
    const fresh = new Y.Doc();
    expect(reg.takeOver(pageId, fresh)).toBe(saver);
    await go.storesReached(2);
    await waitFor(() => !saver.dirty);
    expect(go.text(pageId)).toBe("zz");
  });

  test("flushPages leaves a saver in failure backoff alone (no extra load on a sick api)", async () => {
    const go = new FakeGo();
    const { pageId, projectId } = go.addPage();
    const reg = new DocRegistry();
    const doc = new Y.Doc();
    const saver = new DocSaver({ pageId, doc, api: go, broadcast: () => {}, close: () => {}, sleep: () => new Promise<void>(() => {}) });
    reg.track(pageId, saver, projectId);
    go.storeDown = true;
    textIn(doc).insert(0, "x");
    saver.markDirty();
    await go.storesReached(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(saver.backingOff).toBe(true);
    const started = Date.now();
    await reg.flushPages([pageId], 3_000);
    expect(Date.now() - started).toBeLessThan(100);
    expect(go.stores).toHaveLength(1); // not woken
  });

  test("flushAll stores every dirty document and gives up after timeoutMs", async () => {
    const go = new FakeGo();
    const reg = new DocRegistry();
    const pages = [go.addPage(), go.addPage()];
    const docs = pages.map(({ pageId, projectId }) => {
      const { doc, saver } = saverOn(go, pageId);
      reg.track(pageId, saver, projectId);
      textIn(doc).insert(0, pageId);
      return doc;
    });
    // No markDirty (the debounce has not fired): flushAll stores them anyway.
    await reg.flushAll(20_000);
    for (const [i, p] of pages.entries()) expect(go.text(p.pageId)).toBe(pageText(docs[i]!));
    expect(reg.dirtyCount()).toBe(0);

    // A hanging api: flushAll returns after the timeout with the work still pending.
    vi.useFakeTimers();
    try {
      go.hold();
      textIn(docs[0]!).insert(0, "x");
      let done = false;
      const flushing = reg.flushAll(20_000).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(19_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await flushing;
      expect(done).toBe(true);
      expect(reg.dirtyCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    void textOf;
  });
});
