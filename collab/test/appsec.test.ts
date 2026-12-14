import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { authedRaw, connectProvider, makeToken, pageClaims, sleep, startCollab, testConfig, updateFrame, waitFor, type Running, type TestClaims } from "./helpers.js";

/**
 * The three High findings of the security review of the repair that moved nodes
 * (the design before the gate), from its proofs. This file uses nothing of the
 * gate or the repair, so it also runs against a server without them, where it
 * has to fail: `git show <commit>:collab/src/…` into a copy of this package.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const page = (d: Y.Doc) => d.getXmlFragment("default");
const el = (name: string, kids: unknown[] = []) => {
  const e = new Y.XmlElement(name);
  if (kids.length > 0) e.insert(0, kids as Y.XmlElement[]);
  return e;
};
const txt = (s: string) => {
  const t = new Y.XmlText();
  t.insert(0, s);
  return t;
};
const p = (...kids: unknown[]) => el("paragraph", kids);
const copyOf = (doc: Y.Doc) => {
  const c = new Y.Doc();
  Y.applyUpdate(c, Y.encodeStateAsUpdate(doc));
  return c;
};
const edit = (doc: Y.Doc, change: (root: Y.XmlFragment) => void) => {
  const out: Uint8Array[] = [];
  const note = (u: Uint8Array) => out.push(u);
  doc.on("update", note);
  doc.transact(() => change(page(doc)));
  doc.off("update", note);
  return Y.mergeUpdates(out);
};

/** A page with `stored` in it, a colleague on it, and a way for hostile clients to join. */
async function scene(stored: (root: Y.XmlFragment) => void = () => {}) {
  const r: Running = await startCollab(testConfig());
  cleanups.push(() => r.collab.shutdown(0));
  const start = new Y.Doc();
  edit(start, (root) => {
    root.push([p(txt("hello"))]);
    stored(root);
  });
  const claims = pageClaims(r.go, Date.now());
  Object.assign(r.go.pages.get(claims.pid)!, { state: Y.encodeStateAsUpdate(start), rev: 1 });
  const also = () => pageClaims(r.go, Date.now(), { pid: claims.pid, prj: claims.prj });
  const token = (c: TestClaims) => makeToken(c, r.cfg.collabTokenSecret);
  const anna = connectProvider({ url: r.url, name: `page:${claims.pid}`, token: token(claims) });
  cleanups.push(() => anna.destroy());
  expect(await anna.outcome).toBe("synced");
  const server = () => r.collab.hocuspocus.documents.get(`page:${claims.pid}`)!;
  const original = server();
  return {
    server,
    async hostile() {
      const before = server().getConnections().length;
      const client = await authedRaw(r.url, also(), r.cfg.collabTokenSecret);
      cleanups.push(() => client.ws.terminate());
      await waitFor(() => server().getConnections().length > before);
      return { closed: client.closed, send: (u: Uint8Array) => client.send(updateFrame(`page:${claims.pid}`, u)) };
    },
    /** The colleague never noticed, and what she types now is stored. */
    async colleagueGoesOn() {
      expect(anna.closeCodes).toEqual([]);
      expect(server()).toBe(original);
      const text = (page(anna.doc).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(text.length, " Anna");
      await waitFor(() => {
        const d = new Y.Doc();
        Y.applyUpdate(d, r.go.pages.get(claims.pid)!.state);
        return page(d).get(0)?.toString().includes("hello Anna") ?? false;
      }, 15_000);
    },
  };
}

/** The longest time the event loop stood still while `work` ran. */
async function longestPause(work: () => Promise<unknown>): Promise<number> {
  let worst = 0;
  let last = performance.now();
  const beat = () => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  };
  const timer = setInterval(beat, 5);
  try {
    await work();
    await sleep(20);
    beat();
  } finally {
    clearInterval(timer);
  }
  return worst;
}

describe("High 1: the process died (push(...pending) overflowed the stack)", () => {
  test("150,000 nodes that wait for a missing part, then another change: nothing waits in the document, and the page stays up", async () => {
    const s = await scene();
    const evil = await s.hostile();
    const g = copyOf(s.server());
    edit(g, (root) => root.push([p()])); // never sent
    const half = () => edit(g, (root) => root.push(Array.from({ length: 75_000 }, () => new Y.XmlElement("p"))));
    evil.send(half());
    evil.send(half());
    evil.send(edit(copyOf(s.server()), (root) => root.push([p()])));
    expect((await evil.closed).code).toBeGreaterThanOrEqual(4400);
    expect(s.server().store.pendingStructs).toBeNull();
    await s.colleagueGoesOn();
  }, 30_000);
});

describe("High 2: text was lost without a sign (nesting in another root)", () => {
  test.each([true, false])("5,000 levels in another root (then a tiny deletion: %s) never get in", async (andDelete) => {
    const s = await scene();
    const evil = await s.hostile();
    const doc = copyOf(s.server());
    let into: Y.XmlFragment = doc.getXmlFragment("x");
    const top = new Y.XmlElement("b");
    for (let round = 0; round < 25; round++) {
      evil.send(
        edit(doc, () => {
          for (let i = 0; i < 200; i++) {
            const e = round + i === 0 ? top : new Y.XmlElement("b");
            into.insert(0, [e]);
            into = e;
          }
        }),
      );
    }
    const { client, clock } = top._item!.id;
    const vu = (n: number): number[] => (n > 127 ? [(n % 128) | 128, ...vu(Math.floor(n / 128))] : [n]);
    if (andDelete) evil.send(Uint8Array.from([0, 1, ...vu(client), 1, ...vu(clock), 1]));
    expect((await evil.closed).code).toBe(4400);
    expect([...s.server().share.keys()]).toEqual(["default"]);
    await s.colleagueGoesOn();
  }, 30_000);
});

/** 55 quotes in each other with 60,000 paragraphs in the last one. */
const deepAndWide = (root: Y.XmlFragment) => {
  let inner: Y.XmlFragment = root;
  for (let i = 0; i < 55; i++) {
    const q = el("blockquote");
    inner.push([q]);
    inner = q;
  }
  inner.push(Array.from({ length: 60_000 }, () => p()));
};

type Freeze = [string, ((root: Y.XmlFragment) => void) | undefined, (root: Y.XmlFragment) => void];
const FREEZES: Freeze[] = [
  [
    "an object as attribute on each of 55 quotes around 60,000 paragraphs",
    deepAndWide,
    (root) => {
      for (let q = root.get(1); q instanceof Y.XmlElement && q.nodeName === "blockquote"; q = q.get(0)) q.setAttribute("a", {} as string);
    },
  ],
  ["40,000 paragraphs in a paragraph", undefined, (root) => root.push([p(...Array.from({ length: 40_000 }, () => p()))])],
  ["20,000 paragraphs with an element called text each", undefined, (root) => root.push(Array.from({ length: 20_000 }, () => p(el("text"))))],
];

describe("High 3: one small message froze everybody", () => {
  test.each(FREEZES)("%s: refused, without standing still", async (_what, stored, change) => {
    const s = await scene(stored);
    const evil = await s.hostile();
    const update = edit(copyOf(s.server()), change);
    const pause = await longestPause(async () => {
      evil.send(update);
      expect((await evil.closed).code).toBe(4400);
    });
    expect(pause).toBeLessThan(1_500);
    await s.colleagueGoesOn();
  }, 60_000);
});
