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
    expect([...removed]).toEqual([10, 12]);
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
    const seenByB = () => pb.provider.awareness!.getStates().get(aClient) as { user?: { id?: string }; n?: number; blob?: string } | undefined;

    pa.provider.setAwarenessField("user", { id: a.uid, name: "A" });
    await waitFor(() => seenByB()?.user?.id === a.uid);

    // Pretending to be someone else: dropped, B keeps the honest state.
    pa.provider.setAwarenessField("user", { id: b.uid, name: "B (fake)" });
    await sleep(300);
    expect(seenByB()?.user?.id).toBe(a.uid);

    // Over 4 KiB: dropped.
    pa.provider.setAwarenessField("user", { id: a.uid, name: "A" });
    await sleep(250);
    pa.provider.setAwarenessField("blob", "z".repeat(5_000));
    await sleep(300);
    expect(seenByB()?.blob).toBeUndefined();
    pa.provider.setAwarenessField("blob", null);
    await sleep(1_100);

    // More than 5 per second: the excess is dropped.
    const received: number[] = [];
    pb.provider.awareness!.on("change", ({ updated }: { updated: number[] }) => {
      if (updated.includes(aClient)) received.push(Date.now());
    });
    for (let n = 1; n <= 20; n++) pa.provider.setAwarenessField("n", n);
    await sleep(400);
    expect(received.length).toBeGreaterThan(0);
    expect(received.length).toBeLessThanOrEqual(5);
    expect(seenByB()?.n).toBeLessThan(20);
  }, 15_000);
});
