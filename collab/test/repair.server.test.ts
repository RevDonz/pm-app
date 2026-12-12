import { afterEach, describe, expect, test } from "vitest";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";
import { MAX_MOVES_PER_MIN } from "../src/limits.js";
import { MAX_NODES } from "../src/schema.js";
import { authedRaw, BASE_URL, claims, connectProvider, makeToken, pageClaims, sleep, startCollab, updateFrame, waitFor, wsWithOrigin, type RawClient, type Running, type TestClaims, type TestProvider } from "./helpers.js";
import { chars, copyOf, docOf, el, innermost, json, misfit, p, page, prune, sorted, txt } from "./ydoc.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function running(): Promise<Running> {
  const r = await startCollab();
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

/** A browser tab that already has `doc` (with changes the server has not seen), like the web's provider. */
function tab(r: Running, c: TestClaims, doc: Y.Doc): { codes: number[]; synced: Promise<void>; provider: HocuspocusProvider } {
  const codes: number[] = [];
  const socket = new HocuspocusProviderWebsocket({ url: r.url, WebSocketPolyfill: wsWithOrigin(BASE_URL), maxAttempts: 1 });
  socket.on("close", ({ event }: { event: { code: number } }) => codes.push(event.code));
  let done!: () => void;
  const synced = new Promise<void>((resolve) => (done = resolve));
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: `page:${c.pid}`, document: doc, token: makeToken(c, r.cfg.collabTokenSecret), onSynced: () => done() });
  provider.attach();
  cleanups.push(() => (provider.destroy(), socket.destroy()));
  return { codes, synced, provider };
}
let smallId = 1;
/** Sends what `edit` changes, as one raw update; a small client id makes it as compact as it can be. */
function attack(client: RawClient, from: Y.Doc, name: string, edit: (root: Y.XmlFragment) => void): void {
  const d = copyOf(from);
  d.clientID = smallId++;
  let update: Uint8Array = new Uint8Array();
  d.on("update", (u: Uint8Array) => (update = u));
  d.transact(() => edit(page(d)));
  client.send(updateFrame(name, update));
}

describe("repair in the running server", () => {
  test("hostile shapes: no colleague's document ever holds one, later text is saved, and the sender is closed when it goes on", async () => {
    const r = await running();
    const c = pageWith(r, docOf(p(txt("hello"))));
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    const states: Array<string | null> = [];
    anna.doc.on("update", () => states.push(misfit(anna.doc)));
    const evil = await authedRaw(r.url, also(r, c), r.cfg.collabTokenSecret);
    cleanups.push(() => evil.ws.terminate());
    const name = `page:${c.pid}`;
    await waitFor(() => serverDoc(r, c).getConnectionsCount() === 2);

    const shapes: Array<(root: Y.XmlFragment) => void> = [
      (root) => root.push([txt("root") as unknown as Y.XmlElement, new Y.Map() as unknown as Y.XmlElement]),
      (root) => root.push([p(txt("x"), new Y.Map()), el("heading", { level: 10n }, txt("y"))]),
      (root) => root.push([el("text"), el("doc", {}, p(txt("z")))]),
    ];
    for (const shape of shapes) attack(evil, serverDoc(r, c), name, shape);
    await waitFor(() => chars(anna.doc) === "hellorootxyz" || sorted(chars(anna.doc)) === sorted("hellorootxyz"));
    const first = (page(anna.doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    first.insert(5, " Anna");
    await waitFor(() => sorted(chars(stored(r, c))) === sorted("hello Annarootxyz"), 10_000);
    expect(misfit(stored(r, c))).toBeNull();
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((s) => s === null)).toBe(true); // the repair came with the update, not after it
    expect(anna.stateless).not.toContain('{"type":"save_rejected"}');

    for (let i = 0; i <= MAX_MOVES_PER_MIN; i++) attack(evil, serverDoc(r, c), name, shapes[0]!);
    expect((await evil.closed).code).toBe(4400);
    expect(misfit(serverDoc(r, c))).toBeNull();
    await waitFor(() => JSON.stringify(json(anna.doc)) === JSON.stringify(json(serverDoc(r, c))));
    expect(states.every((s) => s === null)).toBe(true);
    expect(anna.closeCodes).toEqual([]);
  }, 20_000);

  test("an update nested hundreds deep closes the sender 4400 and changes nothing", async () => {
    const r = await running();
    const c = pageWith(r, docOf(p(txt("hello"))));
    const evil = await authedRaw(r.url, c, r.cfg.collabTokenSecret);
    cleanups.push(() => evil.ws.terminate());
    await waitFor(() => serverDoc(r, c)?.getConnectionsCount() === 1);
    const anna = open(r, also(r, c));
    expect(await anna.outcome).toBe("synced");
    attack(evil, serverDoc(r, c), `page:${c.pid}`, (root) => {
      let into: Y.XmlFragment = root;
      for (let i = 0; i < 5_000; i++) {
        const e = el("blockquote");
        into.insert(0, [e]);
        into = e;
      }
    });
    expect((await evil.closed).code).toBe(4400);
    expect(json(serverDoc(r, c)).content).toHaveLength(1);
  });

  test("a stored page that nests thousands deep (it never comes from collab) is not opened: 4503, nothing crashes", async () => {
    const r = await running();
    const doc = new Y.Doc();
    doc.transact(() => {
      let into: Y.XmlFragment = page(doc);
      for (let i = 0; i < 5_000; i++) {
        const e = el("blockquote");
        into.insert(0, [e]);
        into = e;
      }
    });
    const t = open(r, pageWith(r, doc));
    expect(await t.outcome).toEqual({ failed: "4503" });
    await waitFor(() => t.closeCodes.includes(4503));
    expect(await open(r, pageWith(r, docOf(p(txt("fine"))))).outcome).toBe("synced");
  });

  test("two tabs of a newer version with unsent changes connect after a restart: every character once, also after they connect again", async () => {
    const r = await running();
    const start = docOf(p(txt("top")), el("callout", { tone: "warn" }, p(txt("hello")), p(txt("world"))), p(txt("end")));
    const c = pageWith(r, start);
    const [anna, budi] = [copyOf(start), copyOf(start)];
    const line = (d: Y.Doc, i: number) => ((page(d).get(1) as Y.XmlElement).get(i) as Y.XmlElement).get(0) as Y.XmlText;
    // Typed, deleted and Enter pressed while collab was away.
    anna.transact(() => line(anna, 0).insert(5, " ANNA"));
    anna.transact(() => {
      line(anna, 1).delete(2, 3);
      (page(anna).get(1) as Y.XmlElement).insert(2, [p(txt("rld"))]);
    });
    budi.transact(() => line(budi, 0).insert(0, "BUDI "));
    budi.transact(() => line(budi, 0).delete(5, 1)); // the h
    const expected = "topBUDI ello ANNAworldend";

    const a = tab(r, c, anna);
    await a.synced;
    const b = tab(r, also(r, c), budi);
    await b.synced;
    await waitFor(() => chars(serverDoc(r, c)) === expected);
    await waitFor(() => chars(anna) === expected && chars(budi) === expected);
    expect(misfit(anna)).toBeNull();
    // Connect again: the tabs now know the originals as deleted, which must not delete the copies.
    b.provider.destroy();
    const b2 = tab(r, also(r, c), copyOf(budi));
    await b2.synced;
    await sleep(200);
    expect(chars(serverDoc(r, c))).toBe(expected);
    await r.collab.registry.flushAll(5_000);
    expect(chars(stored(r, c))).toBe(expected);
    expect(misfit(stored(r, c))).toBeNull();
  }, 20_000);

  test("the depth trap with two honest browsers that cut off what is too deep: Anna's text survives, live, after offline typing and after both connect again", async () => {
    const r = await running();
    let trap = p();
    for (let i = 0; i < 61; i++) trap = el("blockquote", {}, trap);
    const c = pageWith(r, docOf(trap));
    expect(misfit(stored(r, c))).toBeNull();
    const browser = () => {
      const doc = new Y.Doc();
      doc.on("beforeObserverCalls", (tr: Y.Transaction) => {
        if (!tr.local) prune(doc);
      });
      return doc;
    };
    const deeper = (doc: Y.Doc, first: string, second: string) =>
      doc.transact(() => {
        const at = innermost(doc);
        at.push([txt(first)]);
        (at.parent as Y.XmlElement).push([el("blockquote", {}, el("blockquote", {}, p(txt(second))))]);
      });
    const [annaDoc, budiDoc] = [browser(), browser()];
    let anna = tab(r, c, annaDoc);
    const budi = tab(r, also(r, c), budiDoc);
    await Promise.all([anna.synced, budi.synced]);
    deeper(annaDoc, "one ", "two ");
    page(budiDoc).push([p(txt("Budi "))]); // at the same time: each gets the other's change
    const all = (want: string) => waitFor(() => [serverDoc(r, c), annaDoc, budiDoc].every((d) => sorted(chars(d)) === sorted(want)), 5_000);
    await all("one two Budi ");

    // Anna goes on without a connection, in the deepest place there is.
    anna.provider.destroy();
    await waitFor(() => serverDoc(r, c).getConnectionsCount() === 1);
    deeper(annaDoc, "three ", "four ");
    page(budiDoc).push([p(txt("more "))]);
    await waitFor(() => chars(serverDoc(r, c)).includes("more "));
    anna = tab(r, also(r, c), annaDoc);
    await anna.synced;
    await all("one two Budi three four more ");
    // And both again, with everything they know.
    anna.provider.destroy();
    budi.provider.destroy();
    await Promise.all([tab(r, also(r, c), annaDoc).synced, tab(r, also(r, c), budiDoc).synced]);
    await sleep(200);
    await all("one two Budi three four more ");
    expect(misfit(serverDoc(r, c))).toBeNull();
    await r.collab.registry.flushAll(5_000);
    expect(sorted(chars(stored(r, c)))).toBe(sorted("one two Budi three four more "));
  }, 20_000);

  test("a load repair is not a change of its own: nothing is stored until somebody edits", async () => {
    const r = await running();
    const c = pageWith(r, docOf(el("callout", {}, p(txt("hi")))));
    const reader = open(r, { ...c, m: "r" });
    expect(await reader.outcome).toBe("synced");
    await waitFor(() => chars(reader.doc) === "hi");
    expect(misfit(reader.doc)).toBeNull();
    await sleep(100);
    expect(r.collab.registry.dirtyCount()).toBe(0);
    expect(r.go.stores).toHaveLength(0);
  });

  test("a page Go refuses (422) is kept when the last person leaves, and stored after the next change", async () => {
    const r = await running();
    const c = pageWith(r, docOf(p(txt("a"))));
    r.go.storeScript = Array.from({ length: 4 }, () => ({ kind: "rejected" as const }));
    const anna = open(r, c);
    expect(await anna.outcome).toBe("synced");
    ((page(anna.doc).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, "bc");
    await waitFor(() => anna.stateless.includes('{"type":"save_rejected"}'), 5_000);
    anna.destroy();
    await waitFor(() => r.collab.hocuspocus.documents.size === 0, 5_000);
    expect(r.collab.registry.dirtyCount()).toBe(1);
    const budi = open(r, also(r, c));
    expect(await budi.outcome).toBe("synced");
    await waitFor(() => chars(budi.doc) === "abc");
    r.go.storeScript = [];
    ((page(budi.doc).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(3, "d");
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

  test("a page that would pass Go's 200,000 nodes takes no new ones (page_full), but text still", async () => {
    const r = await running();
    const doc = docOf(p(txt("a")));
    const c = pageWith(r, doc);
    const client = await authedRaw(r.url, c, r.cfg.collabTokenSecret);
    cleanups.push(() => client.ws.terminate());
    await waitFor(() => serverDoc(r, c)?.getConnectionsCount() === 1);
    const name = `page:${c.pid}`;
    const many = () => Array.from({ length: 60_000 }, () => new Y.XmlElement("a"));
    for (const n of [60_001, 120_001, 180_001]) {
      attack(client, doc, name, (root) => root.insert(1, many()));
      await waitFor(() => page(serverDoc(r, c)).length === n, 10_000);
    }
    attack(client, doc, name, (root) => root.insert(1, many()));
    await waitFor(() => client.received.some((b) => b.includes('{"type":"page_full"}')), 10_000);
    attack(client, doc, name, (root) => ((root.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, "b"));
    await waitFor(() => chars(serverDoc(r, c)) === "ab", 10_000);
    expect(page(serverDoc(r, c)).length).toBe(180_001);
    expect(MAX_NODES).toBeLessThan(200_000);
  }, 40_000);
});
