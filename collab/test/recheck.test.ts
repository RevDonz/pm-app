import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ApiClient, CheckPair, CheckResult } from "../src/api.js";
import { RECHECK_FLUSH_MS, Rechecker, type Triple } from "../src/recheck.js";
import "./helpers.js"; // quiet log sink

afterEach(() => {
  vi.useRealTimers();
});

type Closed = Array<[string, "all" | "writers", number]>;

function triples(n: number, o: { projectId?: string; hasWriter?: boolean } = {}, closed: Closed = []): Triple[] {
  return Array.from({ length: n }, () => {
    const t: Triple = {
      pageId: randomUUID(),
      userId: randomUUID(),
      sessionId: randomUUID(),
      projectId: o.projectId ?? randomUUID(),
      hasWriter: o.hasWriter ?? true,
      closeAll: (code) => closed.push([t.userId, "all", code]),
      closeWriters: (code) => closed.push([t.userId, "writers", code]),
    };
    return t;
  });
}

function api(answer: (p: CheckPair) => CheckResult["mode"] | undefined, calls: CheckPair[][] = []): ApiClient {
  return {
    load: () => Promise.reject(new Error("unused")),
    store: () => Promise.reject(new Error("unused")),
    check: async (pairs) => {
      calls.push(pairs);
      return pairs.flatMap((p) => {
        const mode = answer(p);
        return mode ? [{ ...p, mode }] : [];
      });
    },
  };
}

describe("Rechecker", () => {
  test("the 60 s loop checks every triple in batches of 500 (fake timers, 1,200 triples → 3 calls)", async () => {
    vi.useFakeTimers();
    const all = triples(1_200);
    const calls: CheckPair[][] = [];
    const rc = new Rechecker({ api: api(() => "write", calls), collect: () => all });
    rc.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((c) => c.length)).toEqual([500, 500, 200]);
    const sent = calls.flat().map((p) => `${p.pageId}/${p.userId}/${p.sessionId}`);
    expect(new Set(sent).size).toBe(1_200);
    expect(sent.sort()).toEqual(all.map((t) => `${t.pageId}/${t.userId}/${t.sessionId}`).sort());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(6); // every 60 s
    rc.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(6);
  });

  test("runOnce closes none (all connections) and write→read (writers only) with 4403; a missing answer fails closed", async () => {
    const closed: Closed = [];
    const [w, n, rd, readOnly, missing] = [
      triples(1, {}, closed)[0]!,
      triples(1, {}, closed)[0]!,
      triples(1, {}, closed)[0]!,
      triples(1, { hasWriter: false }, closed)[0]!,
      triples(1, {}, closed)[0]!,
    ];
    const modes = new Map<string, CheckResult["mode"]>([
      [w.userId, "write"],
      [n.userId, "none"],
      [rd.userId, "read"],
      [readOnly.userId, "read"],
    ]);
    const rc = new Rechecker({ api: api((p) => modes.get(p.userId)), collect: () => [w, n, rd, readOnly, missing] });
    await rc.runOnce();
    expect(closed.sort()).toEqual(
      [
        [n.userId, "all", 4403],
        [rd.userId, "writers", 4403],
        [missing.userId, "all", 4403],
      ].sort(),
    );
  });

  test("runOnce(projectId) collects that project only; Go-triggered (flushFirst false) checks before it flushes, periodic flushes first; a failing check is survived", async () => {
    const order: string[] = [];
    const p = randomUUID();
    const mine = triples(3, { projectId: p });
    let asked: string | undefined = "unset";
    const flushed: Array<[string[], number]> = [];
    const rc = new Rechecker({
      api: {
        ...api(() => "write"),
        check: async (pairs) => {
          order.push("check");
          return pairs.map((x) => ({ ...x, mode: "write" as const }));
        },
      },
      collect: (projectId) => {
        asked = projectId;
        return mine;
      },
      flush: async (pageIds, timeoutMs) => {
        order.push("flush");
        flushed.push([pageIds, timeoutMs]);
      },
    });
    await rc.runOnce(p); // a project run defaults to check first: the grant is already gone
    expect(asked).toBe(p);
    expect(order).toEqual(["check", "flush"]);
    order.length = 0;
    await rc.runOnce(); // the periodic run stores first
    expect(order).toEqual(["flush", "check"]);
    order.length = 0;
    await rc.runOnce(p, { flushFirst: true });
    expect(order).toEqual(["flush", "check"]);
    expect(RECHECK_FLUSH_MS).toBe(3_000);
    expect(flushed[0]![1]).toBe(3_000);
    expect(new Set(flushed[0]![0])).toEqual(new Set(mine.map((t) => t.pageId)));

    // A failing check closes nothing and does not throw.
    const closed: Closed = [];
    const broken = new Rechecker({
      api: { ...api(() => "none"), check: () => Promise.reject(new Error("api down")) },
      collect: () => triples(2, {}, closed),
    });
    await expect(broken.runOnce()).resolves.toBeUndefined();
    expect(closed).toEqual([]);
    // Nothing connected: no call at all.
    const calls: CheckPair[][] = [];
    await new Rechecker({ api: api(() => "write", calls), collect: () => [] }).runOnce();
    expect(calls).toHaveLength(0);
  });
});
