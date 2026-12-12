import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import type { ApiClient, StoreOutcome } from "../src/api.js";
import { DB_ORIGIN, DocSaver, NO_GRANT_MAX_ATTEMPTS, NO_GRANT_RETRY_MS, backoffMs } from "../src/saver.js";
import { encodeStateless, type StatelessMsg } from "../src/stateless.js";
import { FakeGo, containsState } from "./fakeApi.js";
import { waitFor } from "./helpers.js"; // also installs the quiet log sink

/** Waits until the saver has nothing unsaved (without flush(), which caps backoff sleeps). */
const settle = (saver: DocSaver) => waitFor(() => !saver.dirty, 10_000);

const RETRY: StoreOutcome = { kind: "retry", status: 503 };

/** A saver on one page of a FakeGo, with recorded broadcasts, closes and sleeps. */
function setup(o: { text?: string; go?: FakeGo; pageId?: string; onSleep?: (ms: number) => void } = {}) {
  const go = o.go ?? new FakeGo();
  const pageId = o.pageId ?? go.addPage({ text: o.text }).pageId;
  const doc = new Y.Doc();
  const page = go.pages.get(pageId)!;
  Y.applyUpdate(doc, page.state, DB_ORIGIN); // as onLoadDocument does
  const sent: StatelessMsg[] = [];
  const closes: Array<[number, string]> = [];
  const sleeps: number[] = [];
  const saver = new DocSaver({
    pageId,
    doc,
    api: go,
    broadcast: (m) => sent.push(m),
    close: (code, reason) => closes.push([code, reason]),
    sleep: async (ms) => {
      sleeps.push(ms);
      o.onSleep?.(ms);
      // Yield a macrotask, so a saver that loops without end cannot starve timers.
      await new Promise((r) => setImmediate(r));
    },
  });
  saver.baseRev = page.rev;
  const text = doc.getText("t");
  const edit = (s: string, user?: string) => {
    if (user) saver.noteEditor(user);
    text.insert(text.length, s);
  };
  return { go, pageId, doc, saver, sent, closes, sleeps, edit, text: () => text.toString() };
}

describe("DocSaver", () => {
  test("two triggers while a store is in flight → one request at a time; the second carries the state at its own start", async () => {
    const s = setup();
    const release1 = s.go.hold();
    s.edit("a");
    s.saver.markDirty();
    await s.go.storesReached(1);
    s.edit("b");
    s.saver.markDirty();
    s.saver.markDirty();
    const flushed = s.saver.flush();
    expect(s.go.stores).toHaveLength(1);
    const release2 = s.go.hold();
    release1();
    await s.go.storesReached(2);
    s.edit("c"); // arrives while the second store is in flight
    release2();
    await flushed;
    expect(s.go.stores.map((c) => c.text)).toEqual(["a", "ab", "abc"]);
    expect(s.go.stores.map((c) => c.req.baseRev)).toEqual([0, 1, 2]);
    expect(s.go.maxInFlight).toBe(1);
    expect(s.go.text(s.pageId)).toBe("abc");
    expect(s.saver.dirty).toBe(false);
    expect(s.go.violations).toEqual([]);
  });

  test("api 503 then recovers with two saves pending → the stored state is the latest; base_rev rises by one per success", async () => {
    let sleepCount = 0;
    const s = setup({
      text: "x",
      onSleep: () => {
        sleepCount += 1;
        // A second save is triggered during the outage, between retries.
        if (sleepCount === 1) {
          s.edit("2");
          s.saver.markDirty();
        }
      },
    });
    s.go.storeScript = [RETRY, RETRY, RETRY];
    s.edit("1");
    s.saver.markDirty();
    await settle(s.saver);
    const sent = s.go.stores;
    // Every attempt re-encoded the state at its own start: never older than the one before.
    for (let i = 1; i < sent.length; i++) expect(containsState(sent[i]!.req.state, sent[i - 1]!.req.state)).toBe(true);
    expect(sent.map((c) => c.text)).toEqual(["x1", "x12", "x12", "x12"]);
    const oks = sent.filter((c) => c.outcome?.kind === "ok");
    expect(oks).toHaveLength(1); // both pending saves land in one store
    expect(oks[0]!.req.baseRev).toBe(1);
    expect(s.go.pages.get(s.pageId)!.rev).toBe(2);
    expect(s.saver.baseRev).toBe(2);
    expect(s.go.text(s.pageId)).toBe("x12");
    expect(s.sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(s.sent).toEqual([{ type: "saved", content_rev: 2 }]);

    // A later change after recovery: base_rev rises by exactly one again.
    s.edit("3");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores.at(-1)!.req.baseRev).toBe(2);
    expect(s.go.pages.get(s.pageId)!.rev).toBe(3);
    expect(s.go.violations).toEqual([]);
  });

  test("409 stale_store → DB state applied, stored again at once with the new base_rev; text from both sides present", async () => {
    const s = setup({ text: "base " });
    s.go.storeFromElsewhere(s.pageId, (d) => d.getText("t").insert(0, "theirs ")); // rev 2 elsewhere
    s.edit("mine", "u1");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores.map((c) => [c.req.baseRev, c.outcome?.kind])).toEqual([
      [1, "stale"],
      [2, "ok"],
    ]);
    expect(s.sleeps).toEqual([]); // at once, no backoff
    for (const t of [s.text(), s.go.text(s.pageId)]) {
      expect(t).toContain("theirs");
      expect(t).toContain("mine");
      expect(t).toContain("base");
    }
    expect(s.go.text(s.pageId)).toBe(s.text());
    expect(s.saver.baseRev).toBe(3);
    expect(s.go.violations).toEqual([]);
  });

  test("413 → page_full broadcast, document marked full, no retry", async () => {
    const s = setup();
    s.go.storeScript = [{ kind: "too_large" }];
    s.edit("big");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.sent).toEqual([{ type: "page_full" }]);
    expect(s.saver.full).toBe(true);
    s.edit("more");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });

  test("422 → save_rejected broadcast; no retry until the next change, which stores again", async () => {
    const s = setup();
    s.go.storeScript = [{ kind: "rejected" }];
    s.edit("bad");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.sent).toEqual([{ type: "save_rejected" }]);
    expect(s.saver.dirty).toBe(true); // still unsaved: it must survive the last person leaving
    expect(s.saver.rejected).toBe(true);
    expect(s.saver.unsavedBytes).toBeGreaterThan(0);
    s.saver.markDirty(); // a debounce firing without a new change
    await new Promise((r) => setTimeout(r, 20));
    expect(s.go.stores).toHaveLength(1);
    s.edit(" fixed");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores).toHaveLength(2);
    expect(s.go.text(s.pageId)).toBe("bad fixed");
    expect(s.sleeps).toEqual([]);
  });

  test("a rejected document gets one more try from a flush (shutdown) and from a new load, never a loop", async () => {
    const s = setup();
    const no: StoreOutcome = { kind: "rejected" };
    s.go.storeScript = [no, no, no];
    s.edit("bad");
    s.saver.markDirty();
    await waitFor(() => s.saver.rejected);
    await s.saver.flush(1_000);
    expect(s.go.stores).toHaveLength(2);
    s.saver.retryNow();
    await waitFor(() => s.go.stores.length === 3);
    await new Promise((r) => setTimeout(r, 30));
    expect(s.go.stores).toHaveLength(3);
    expect(s.saver.dirty).toBe(true);
    expect(s.sleeps).toEqual([]);
    await s.saver.flush();
    expect(s.go.text(s.pageId)).toBe("bad");
    expect(s.saver.dirty).toBe(false);
  });

  test("a page that cannot be turned into JSON is rejected, not retried without end", async () => {
    const s = setup();
    const broken = s.doc.getXmlFragment.bind(s.doc);
    s.doc.getXmlFragment = () => {
      throw new Error("broken");
    };
    s.edit("text");
    s.saver.markDirty();
    await waitFor(() => s.saver.rejected);
    expect(s.sent).toEqual([{ type: "save_rejected" }]);
    expect(s.go.stores).toHaveLength(0);
    expect(s.sleeps).toEqual([]);
    s.doc.getXmlFragment = broken;
    s.edit("!");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.text(s.pageId)).toBe("text!");
  });

  test("saved is sent only when nothing that was accepted is still unsaved", async () => {
    const s = setup();
    const release1 = s.go.hold();
    s.edit("a");
    s.saver.markDirty();
    await s.go.storesReached(1);
    s.edit("b"); // accepted while the first store runs
    const release2 = s.go.hold();
    release1();
    await s.go.storesReached(2);
    expect(s.go.stores[0]!.outcome?.kind).toBe("ok");
    expect(s.sent).toEqual([]); // "a" is stored, "b" is not
    release2();
    await settle(s.saver);
    expect(s.sent).toEqual([{ type: "saved", content_rev: 2 }]);
  });

  test("a 410 from store closes 4410 and the saver never stores again", async () => {
    const s = setup();
    s.go.pages.get(s.pageId)!.deleted = true;
    s.edit("late");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.closes).toEqual([[4410, ""]]);
    expect(s.saver.gone).toBe(true);
    expect(s.saver.dirty).toBe(false);
    s.edit("later");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores).toHaveLength(1);
  });

  test("10 consecutive failures → save_failing broadcast; retries continue every 60 s", async () => {
    const s = setup();
    s.go.storeScript = Array.from({ length: 12 }, () => RETRY);
    s.edit("a");
    s.saver.markDirty();
    await settle(s.saver);
    expect(s.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000]);
    expect([1, 2, 6, 7, 8, 20].map(backoffMs)).toEqual([1_000, 2_000, 32_000, 60_000, 60_000, 60_000]);
    // save_failing from the 10th failure on (each later failure repeats it for new connections), then saved.
    expect(s.sent).toEqual([
      { type: "save_failing" },
      { type: "save_failing" },
      { type: "save_failing" },
      { type: "saved", content_rev: 1 },
    ]);
    expect(s.go.stores).toHaveLength(13);
    expect(s.go.maxInFlight).toBe(1);
    // A store that throws (instead of returning retry) is a failure too.
    const throwing: ApiClient = { load: (x) => s.go.load(x), check: (x) => s.go.check(x), store: () => Promise.reject(new Error("boom")) };
    const t = setup();
    const saver = new DocSaver({ pageId: t.pageId, doc: t.doc, api: throwing, broadcast: () => {}, close: () => {}, sleep: async (ms) => { t.sleeps.push(ms); if (t.sleeps.length === 2) saver.stop(); } });
    t.edit("z");
    saver.markDirty();
    await settle(saver);
    expect(t.sleeps).toEqual([1_000, 2_000]);
  });

  test("a store that answers 200 broadcasts saved with the new content_rev, as exact JSON", async () => {
    const s = setup();
    s.edit("hi");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.sent).toEqual([{ type: "saved", content_rev: 1 }]);
    expect(encodeStateless({ type: "saved", content_rev: 7 })).toBe('{"type":"saved","content_rev":7}');
    expect(encodeStateless({ type: "save_failing" })).toBe('{"type":"save_failing"}');
    expect(encodeStateless({ type: "save_rejected" })).toBe('{"type":"save_rejected"}');
    expect(encodeStateless({ type: "page_full" })).toBe('{"type":"page_full"}');
  });

  test("editor_ids are the users who changed the doc since the last success; DB-applied updates are not attributed", async () => {
    const s = setup();
    const release = s.go.hold();
    s.edit("1", "u1");
    s.saver.markDirty();
    await s.go.storesReached(1);
    s.edit("2", "u2"); // during the first store
    release();
    await s.saver.flush();
    expect(s.go.stores.map((c) => [c.req.editorIds, c.req.lastEditorId])).toEqual([
      [["u1"], "u1"],
      [["u2"], "u2"],
    ]);

    // A DB merge (another process's edit) makes nothing dirty and attributes nobody.
    const other = new Y.Doc();
    Y.applyUpdate(other, s.go.pages.get(s.pageId)!.state);
    other.getText("t").insert(0, "elsewhere ");
    Y.applyUpdate(s.doc, Y.encodeStateAsUpdate(other), DB_ORIGIN);
    expect(s.saver.dirty).toBe(false);
    expect(s.saver.unsavedBytes).toBe(0);

    // A 409 merge keeps the attribution of the pending change only.
    s.go.storeFromElsewhere(s.pageId, (d) => d.getText("t").insert(0, ">"));
    s.edit("3", "u3");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores.slice(2).map((c) => [c.outcome?.kind, c.req.editorIds, c.req.lastEditorId])).toEqual([
      ["stale", ["u3"], "u3"],
      ["ok", ["u3"], "u3"],
    ]);
    // A user who edits twice is listed once; a success clears the list.
    s.edit("4", "u4");
    s.edit("5", "u4");
    s.edit("6", "u5");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.go.stores.at(-1)!.req.editorIds.sort()).toEqual(["u4", "u5"]);
    expect(s.go.stores.at(-1)!.req.lastEditorId).toBe("u5");
  });

  test("403 no_grant keeps the changes, retries at the 60 s ceiling without save_rejected, gives up after ≈ 15 min", async () => {
    const s = setup();
    const NG: StoreOutcome = { kind: "no_grant" };
    s.go.storeScript = [NG, NG, NG];
    s.edit("kept", "u1");
    s.saver.markDirty();
    await s.go.storesReached(2);
    expect(s.saver.dirty).toBe(true); // still unsaved while there is no grant
    await settle(s.saver);
    expect(s.sleeps).toEqual([NO_GRANT_RETRY_MS, NO_GRANT_RETRY_MS, NO_GRANT_RETRY_MS]);
    expect(s.sent).toEqual([{ type: "saved", content_rev: 1 }]); // no save_rejected, no save_failing
    expect(s.go.text(s.pageId)).toBe("kept");
    expect(s.go.stores.at(-1)!.req.editorIds).toEqual(["u1"]);

    // Never a grant again: give up after NO_GRANT_MAX_ATTEMPTS (≈ 15 min at 60 s).
    const t = setup();
    t.go.pages.get(t.pageId)!.grant = false;
    t.edit("orphan");
    t.saver.markDirty();
    await settle(t.saver);
    expect(NO_GRANT_MAX_ATTEMPTS * NO_GRANT_RETRY_MS).toBe(15 * 60_000);
    expect(t.go.stores).toHaveLength(NO_GRANT_MAX_ATTEMPTS);
    expect(t.sleeps).toEqual(Array.from({ length: NO_GRANT_MAX_ATTEMPTS - 1 }, () => NO_GRANT_RETRY_MS));
    expect(t.sent).toEqual([]);
    expect(t.saver.unsavedBytes).toBe(0);
  });

  test("while a flush waits, backoff sleeps are at most 1 s (SIGTERM uses the 20 s window)", async () => {
    const s = setup();
    s.go.storeScript = Array.from({ length: 6 }, () => RETRY);
    s.edit("a");
    s.saver.markDirty();
    await s.saver.flush();
    expect(s.sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(s.go.text(s.pageId)).toBe("a");
    // Without a flush the normal backoff applies.
    const t = setup();
    t.go.storeScript = Array.from({ length: 6 }, () => RETRY);
    t.edit("b");
    t.saver.markDirty();
    await settle(t.saver);
    expect(t.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
  });

  test("a store that committed but whose answer was lost: 409, merge, then Go's sha256 no-op; the rev rises once", async () => {
    const s = setup();
    let lose = true;
    const lossy = new DocSaver({
      pageId: s.pageId,
      doc: s.doc,
      api: {
        load: (x) => s.go.load(x),
        check: (x) => s.go.check(x),
        store: async (req) => {
          const out = await s.go.store(req);
          if (lose) {
            lose = false;
            return RETRY; // committed in Go, the answer never arrived
          }
          return out;
        },
      },
      broadcast: (m) => s.sent.push(m),
      close: () => {},
      sleep: async () => {},
    });
    s.saver.stop();
    s.edit("once");
    lossy.markDirty();
    await settle(lossy);
    expect(s.go.stores.map((c) => [c.req.baseRev, c.outcome?.kind])).toEqual([
      [0, "ok"], // committed, answer lost
      [0, "stale"], // the retry learns rev 1 and the (identical) state
      [1, "ok"], // identical state: no UPDATE
    ]);
    expect(s.go.noOps).toBe(1);
    expect(s.go.pages.get(s.pageId)!.rev).toBe(1);
    expect(lossy.baseRev).toBe(1);
    expect(s.sent).toEqual([{ type: "saved", content_rev: 1 }]);
    expect(s.go.text(s.pageId)).toBe("once");
    expect(s.go.violations).toEqual([]);
  });

  test("an empty DB state in a 409 (rev 0, restored backup) is skipped, its content_rev still taken", async () => {
    const s = setup();
    const page = s.go.pages.get(s.pageId)!;
    page.state = new Uint8Array();
    page.rev = 3;
    s.edit("after restore");
    s.saver.markDirty();
    await settle(s.saver);
    expect(s.go.stores.map((c) => [c.req.baseRev, c.outcome?.kind])).toEqual([
      [0, "stale"],
      [3, "ok"],
    ]);
    expect(s.sleeps).toEqual([]);
    expect(s.go.text(s.pageId)).toBe("after restore");
  });

  test("content is yDocToProsemirrorJSON of the 'default' fragment at the attempt's start", async () => {
    const s = setup();
    const frag = s.doc.getXmlFragment("default");
    const p = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    text.insert(0, "hello");
    p.insert(0, [text]);
    frag.insert(0, [p]);
    s.saver.markDirty();
    await settle(s.saver);
    expect(s.go.stores[0]!.req.content).toEqual({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
    });
  });

  test("flush during an in-flight store (SIGTERM) never starts a second store concurrently and waits for the latest state", async () => {
    const s = setup();
    const release = s.go.hold();
    s.edit("a");
    s.saver.markDirty();
    await s.go.storesReached(1);
    s.edit("b");
    const flushes = [s.saver.flush(), s.saver.flush(), s.saver.flush()];
    s.saver.markDirty();
    expect(s.go.stores).toHaveLength(1);
    release();
    await Promise.all(flushes);
    expect(s.go.maxInFlight).toBe(1);
    expect(s.go.stores.map((c) => c.text)).toEqual(["a", "ab"]);
    expect(s.saver.dirty).toBe(false);

    // flush also cuts a backoff sleep short instead of waiting it out.
    let wake: (() => void) | null = null;
    const t = setup();
    const saver = new DocSaver({
      pageId: t.pageId,
      doc: t.doc,
      api: t.go,
      broadcast: () => {},
      close: () => {},
      sleep: () => new Promise<void>((r) => (wake = r)), // never ends on its own
    });
    t.go.storeScript = [RETRY];
    t.edit("q");
    saver.markDirty();
    await t.go.storesReached(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(wake).not.toBeNull();
    await saver.flush();
    expect(t.go.stores).toHaveLength(2);
    expect(t.go.text(t.pageId)).toBe("q");
  });

  test("never stores an older state over a newer one: two processes, random edits, failures, 409s and flushes (C1)", async () => {
    for (let round = 0; round < 25; round++) {
      const go = new FakeGo();
      const { pageId } = go.addPage({ text: "seed " });
      let seed = round + 1;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
      const inFlight = [0, 0];
      const maxInFlight = [0, 0];
      // Two collab processes (e.g. the old one still flushing and the new one after a restart).
      const docs = [0, 1].map(() => {
        const d = new Y.Doc();
        Y.applyUpdate(d, go.pages.get(pageId)!.state, DB_ORIGIN);
        return d;
      });
      const savers = docs.map((doc, i) => {
        const api: ApiClient = {
          load: (x) => go.load(x),
          check: (x) => go.check(x),
          store: async (req) => {
            inFlight[i]! += 1;
            maxInFlight[i] = Math.max(maxInFlight[i]!, inFlight[i]!);
            try {
              if (rnd() < 0.3) await new Promise((r) => setTimeout(r, rnd() * 4)); // slow network
              if (rnd() < 0.2) return RETRY; // api restarting
              if (rnd() < 0.15) {
                await go.store(req); // committed, but the answer is lost
                return RETRY;
              }
              return await go.store(req);
            } finally {
              inFlight[i]! -= 1;
            }
          },
        };
        const sv = new DocSaver({
          pageId,
          doc,
          api,
          broadcast: () => {},
          close: () => {},
          sleep: () => new Promise((r) => setTimeout(r, 0)),
        });
        sv.baseRev = 1;
        return sv;
      });
      const pending: Promise<void>[] = [];
      for (let step = 0; step < 60; step++) {
        const i = rnd() < 0.5 ? 0 : 1;
        const t = docs[i]!.getText("t");
        const r = rnd();
        if (r < 0.45) t.insert(Math.floor(rnd() * (t.length + 1)), `${i}.${step} `);
        else if (r < 0.6 && t.length > 2) t.delete(Math.floor(rnd() * (t.length - 1)), 1);
        else if (r < 0.85) savers[i]!.markDirty();
        else pending.push(savers[i]!.flush()); // SIGTERM-style flush, possibly during a store
        if (rnd() < 0.3) await new Promise((res) => setTimeout(res, 0));
      }
      savers.forEach((sv) => sv.markDirty());
      await Promise.all([...pending, ...savers.map((sv) => sv.flush())]);

      expect(go.violations, `round ${round}`).toEqual([]); // no store ever rolled the DB back
      expect(Math.max(...maxInFlight), `round ${round}`).toBe(1); // single-flight per process
      const db = go.pages.get(pageId)!.state;
      for (const [i, doc] of docs.entries()) {
        expect(savers[i]!.dirty).toBe(false);
        // Nothing either process ever had is missing from the DB.
        expect(containsState(db, Y.encodeStateAsUpdate(doc)), `round ${round} doc ${i}`).toBe(true);
      }
    }
  });
});
