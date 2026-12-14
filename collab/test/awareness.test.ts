import { afterEach, describe, expect, test } from "vitest";
import { filterAwareness } from "../src/awareness.js";
import { connectProvider, makeToken, pageClaims, sleep, startCollab, waitFor, type Running, type TestClaims, type TestProvider } from "./helpers.js";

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
  const p = connectProvider({ url: r.url, name: `page:${c.pid}`, token: makeToken(c, r.cfg.collabTokenSecret) });
  cleanups.push(() => p.destroy());
  return p;
}

describe("awareness", () => {
  test("filterAwareness keeps only the connection's own user, within 4 KiB, and its own removals", () => {
    const states = new Map<number, Record<string, unknown>>([
      [1, { user: { id: "me", name: "Budi" }, cursor: { anchor: 1 } }],
      [2, { user: { id: "someone-else" } }],
      [3, { cursor: 5 }], // no user at all
      [4, { user: { id: "me" }, blob: "x".repeat(5_000) }], // over 4 KiB
      [5, { user: { id: "me", name: "Budi" }, pad: "y".repeat(3_900) }], // just under
    ]);
    const removed = new Set([10, 11, 12]);
    const current = new Map<number, Record<string, unknown>>([
      [10, { user: { id: "me" } }], // mine: may go
      [11, { user: { id: "someone-else" } }], // theirs: kept
      // 12 unknown: removing nothing is harmless
    ]);
    filterAwareness({ userId: "me", states, removedClients: removed, current, maxBytes: 4 * 1024 });
    expect([...states.keys()]).toEqual([1, 5]);
    // A name or colour that is no string makes y-tiptap throw, which hides every caret.
    const labels = new Map<number, Record<string, unknown>>(
      [{ name: "Budi", color: "#5b4cf0" }, {}, { name: 5 }, { color: {} }, { name: "Budi", color: null }, { name: ["x"] }].map((l, i) => [i, { user: { id: "me", ...l } }]),
    );
    filterAwareness({ userId: "me", states: labels, removedClients: new Set(), current, maxBytes: 4 * 1024 });
    expect([...labels.keys()]).toEqual([0, 1]);
    expect([...removed]).toEqual([10, 12]);
    // Setting a client id another user owns is dropped too, even with one's own user.id.
    const takeover = new Map<number, Record<string, unknown>>([[11, { user: { id: "me" } }], [10, { user: { id: "me" }, x: 1 }]]);
    filterAwareness({ userId: "me", states: takeover, removedClients: new Set(), current, maxBytes: 4 * 1024 });
    expect([...takeover.keys()]).toEqual([10]);
  });

  test("awareness with another user.id is dropped; over 4 KiB or more than 5/s is dropped", async () => {
    const r = await running();
    const a = pageClaims(r.go, Date.now());
    const b = pageClaims(r.go, Date.now(), { pid: a.pid, prj: a.prj });
    const pa = open(r, a);
    const pb = open(r, b);
    expect(await pa.outcome).toBe("synced");
    expect(await pb.outcome).toBe("synced");
    const aClient = pa.provider.awareness!.clientID;
    type S = { user?: { id?: string }; n?: number; blob?: string | null };
    const seen: S[] = []; // every state of A's client B ever saw
    pb.provider.awareness!.on("change", () => {
      const st = pb.provider.awareness!.getStates().get(aClient) as S | undefined;
      if (st) seen.push(JSON.parse(JSON.stringify(st)));
    });
    const seenN = (n: number) => waitFor(() => seen.some((x) => x.n === n), 3_000);
    // Each step is spaced 250 ms apart (≤ 4 per second, under the 5/s limit), and
    // every refused step is followed by an accepted marker B must see: since
    // updates arrive in order, B's log then proves the refused one never came.
    const step = async (state: S) => {
      pa.provider.awareness!.setLocalState(state);
      await sleep(250);
    };
    await step({ user: { id: a.uid }, n: 0 });
    await seenN(0);
    await step({ user: { id: b.uid }, n: 1 }); // another user's id: dropped
    await step({ user: { id: a.uid }, n: 2 });
    await seenN(2);
    await step({ user: { id: a.uid }, n: 3, blob: "z".repeat(5_000) }); // over 4 KiB: dropped
    await step({ user: { id: a.uid }, n: 4 });
    await seenN(4);
    expect(seen.some((x) => x.n === 1 || x.user?.id === b.uid)).toBe(false);
    expect(seen.some((x) => x.n === 3 || typeof x.blob === "string")).toBe(false);

    // A burst of 20 within one second after a quiet second: at most 5 pass.
    await sleep(1_100);
    const before = seen.length;
    for (let n = 100; n < 120; n++) pa.provider.awareness!.setLocalState({ user: { id: a.uid }, n });
    await sleep(500);
    const burst = seen.slice(before).filter((x) => (x.n ?? 0) >= 100);
    expect(burst.length).toBeGreaterThan(0);
    expect(burst.length).toBeLessThanOrEqual(5);
    expect(burst.some((x) => x.n === 119)).toBe(false);
  }, 15_000);
});
