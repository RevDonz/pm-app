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
    expect(p1.doc.getText("t").toString()).toBe(""); // nothing of the page reached the client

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

    // None of them left a document or a saver behind.
    expect(r.collab.hocuspocus.documents.size).toBe(0);
    expect(r.collab.registry.size).toBe(0);

    // The control: the right project loads the DB state.
    const ok = claims(Date.now(), { pid: real.pageId, prj: real.projectId });
    const p2 = open(r, ok);
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => p2.doc.getText("t").toString() === "secret");
  });

  test("200 → saved {content_rev} to every connection of the document", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj, m: "r" });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    pa.doc.getText("t").insert(0, "hello");
    await waitFor(() => r.go.stores.length === 1, 5_000); // after the 2 s debounce
    for (const p of [pa, pb]) await waitFor(() => p.stateless.includes('{"type":"saved","content_rev":1}'));
    expect(r.go.text(a.pid)).toBe("hello");
    expect(r.go.stores[0]!.req).toMatchObject({ pageId: a.pid, baseRev: 0, editorIds: [a.uid], lastEditorId: a.uid });
    // content is yDocToProsemirrorJSON(doc, "default") of the state at the attempt's start.
    expect(r.go.stores[0]!.req.content).toEqual({ type: "doc", content: [] });
  });

  test("a 409 merge on a live document reaches every client and attributes only the editor", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    r.go.storeFromElsewhere(a.pid, (d) => d.getText("t").insert(0, "elsewhere ")); // another process, rev 1
    pa.doc.getText("t").insert(0, "mine");
    await waitFor(() => r.go.stores.some((s) => s.outcome?.kind === "ok"), 5_000);
    expect(r.go.stores.map((s) => [s.outcome?.kind, s.req.editorIds, s.req.lastEditorId])).toEqual([
      ["stale", [a.uid], a.uid],
      ["ok", [a.uid], a.uid],
    ]);
    // The DB merge was broadcast: both clients converge on both sides' text.
    for (const p of [pa, pb]) {
      await waitFor(() => /elsewhere/.test(p.doc.getText("t").toString()) && /mine/.test(p.doc.getText("t").toString()));
    }
    expect(r.go.text(a.pid)).toBe(pa.doc.getText("t").toString());
    // Nothing more to store: the merge itself is not an unsaved change.
    await new Promise((res) => setTimeout(res, 2_500));
    expect(r.go.stores).toHaveLength(2);
    expect(r.go.violations).toEqual([]);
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
    pa.doc.getText("t").insert(0, "too late");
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
    p1.doc.getText("t").insert(0, "unsaved words");
    await waitFor(() => r.collab.hocuspocus.documents.get(`page:${c.pid}`)?.getText("t").toString() === "unsaved words");
    p1.destroy(); // the last connection closes while the api is down
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000); // Hocuspocus unloaded it …
    expect(r.collab.registry.dirtyCount()).toBe(1); // … the registry kept it
    expect(r.collab.registry.unsavedBytes()).toBeGreaterThan(0);

    // A new connection (fresh token), api still down: it gets the unsaved text from memory.
    const p2 = open(r, again(c));
    expect(await p2.outcome).toBe("synced");
    await waitFor(() => p2.doc.getText("t").toString() === "unsaved words");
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
    p2.doc.getText("t").insert(0, "more ");
    await waitFor(() => r.collab.hocuspocus.documents.get(`page:${c.pid}`)?.getText("t").toString() === "more unsaved words");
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
    p1.doc.getText("t").insert(0, "mine ");
    await waitFor(() => r.collab.hocuspocus.documents.get(`page:${c.pid}`)?.getText("t").length === 5);
    p1.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    // Another process stored meanwhile; the api comes back.
    r.go.storeFromElsewhere(c.pid, (d) => d.getText("t").insert(0, "theirs "));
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
    await waitFor(() => /theirs/.test(p2.doc.getText("t").toString()) && /mine/.test(p2.doc.getText("t").toString()));
    await r.collab.registry.flushAll(5_000);
    expect(r.go.text(c.pid)).toContain("theirs");
    expect(r.go.text(c.pid)).toContain("mine");
    expect(r.go.violations).toEqual([]);
  });
});

describe("DocRegistry", () => {
  function saverOn(go: FakeGo, pageId: string, doc = new Y.Doc()) {
    Y.applyUpdate(doc, go.pages.get(pageId)!.state, DB_ORIGIN);
    const saver = new DocSaver({ pageId, doc, api: go, broadcast: () => {}, close: () => {}, sleep: async () => {} });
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
    doc.getText("t").insert(1, "b");
    saver.markDirty();
    reg.retain(pageId, doc, saver);
    doc.destroy(); // Hocuspocus destroys its document after unload
    expect(reg.dirtyCount()).toBe(1);
    reg.dropIfClean(pageId);
    expect(reg.size).toBe(1); // dirty: kept

    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, go.pages.get(pageId)!.state, DB_ORIGIN);
    expect(reg.takeOver(pageId, fresh)).toBe(saver);
    expect(fresh.getText("t").toString()).toBe("ab");
    expect(reg.takeOver(pageId, new Y.Doc())).toBeNull(); // not retained any more
    fresh.getText("t").insert(2, "c"); // the saver follows the new document
    go.down = false;
    await saver.flush();
    expect(go.text(pageId)).toBe("abc");
    reg.retain(pageId, fresh, saver);
    reg.dropIfClean(pageId);
    expect(reg.size).toBe(0);
  });

  test("flushAll stores every dirty document and gives up after timeoutMs", async () => {
    const go = new FakeGo();
    const reg = new DocRegistry();
    const pages = [go.addPage(), go.addPage()];
    const docs = pages.map(({ pageId, projectId }) => {
      const { doc, saver } = saverOn(go, pageId);
      reg.track(pageId, saver, projectId);
      doc.getText("t").insert(0, pageId);
      return doc;
    });
    // No markDirty (the debounce has not fired): flushAll stores them anyway.
    await reg.flushAll(20_000);
    for (const [i, p] of pages.entries()) expect(go.text(p.pageId)).toBe(docs[i]!.getText("t").toString());
    expect(reg.dirtyCount()).toBe(0);

    // A hanging api: flushAll returns after the timeout with the work still pending.
    vi.useFakeTimers();
    try {
      go.hold();
      docs[0]!.getText("t").insert(0, "x");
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
