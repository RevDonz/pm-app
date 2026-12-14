import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { AccessChecker, MAX_CONNECT_CHECKS_IN_FLIGHT } from "../src/access.js";
import { CheckError, type CheckPair, type CheckResult } from "../src/api.js";
import { ACCESS_CHECK_TIMEOUT_MS, PREAUTH_TIMEOUT_MS } from "../src/limits.js";
import { captureLogs, sleep, waitFor } from "./helpers.js";

type Call = { pairs: CheckPair[]; timeoutMs: number | undefined; answer(r: CheckResult[]): void; fail(err: Error): void };

/** A Go that answers when the test says so. */
function manual(): { calls: Call[]; check(pairs: CheckPair[], timeoutMs?: number): Promise<CheckResult[]> } {
  const calls: Call[] = [];
  return {
    calls,
    check: (pairs, timeoutMs) =>
      new Promise((resolve, reject) => calls.push({ pairs, timeoutMs, answer: resolve, fail: reject })),
  };
}

const pair = (): CheckPair => ({ pageId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() });
const all = (c: Call, mode: CheckResult["mode"]) => c.answer(c.pairs.map((p) => ({ ...p, mode })));

describe("AccessChecker", () => {
  test("the check and one repeat fit in the 5 s pre-auth limit", () => {
    expect(ACCESS_CHECK_TIMEOUT_MS).toBe(2_000);
    expect(2 * ACCESS_CHECK_TIMEOUT_MS).toBeLessThan(PREAUTH_TIMEOUT_MS);
    expect(MAX_CONNECT_CHECKS_IN_FLIGHT).toBe(2); // of Go's 4 slots for load and check
  });

  test("pairs that arrive together share a call, equal pairs are sent once, and each gets its own answer; one left out is none", async () => {
    const go = manual();
    const ac = new AccessChecker(go, 1_000);
    const [a, b, c] = [pair(), pair(), pair()];
    const asked = [a, b, c, { ...a }].map((p) => ac.check(p));
    await waitFor(() => go.calls.length === 1);
    expect(go.calls[0]!.pairs).toEqual([a, b, c]);
    expect(go.calls[0]!.timeoutMs).toBe(1_000);
    go.calls[0]!.answer([{ ...b, mode: "read" }, { ...a, mode: "write" }]);
    expect(await Promise.all(asked)).toEqual(["write", "read", "none", "write"]);
  });

  test("at most 2 calls in flight and 500 pairs a call; nobody joins a call that has left", async () => {
    const go = manual();
    const ac = new AccessChecker(go, 5_000);
    const same = pair();
    const first = ac.check(same);
    await waitFor(() => go.calls.length === 1);
    const second = ac.check(same); // the same pair again: a newer question
    await waitFor(() => go.calls.length === 2);
    const many = Array.from({ length: 600 }, () => ac.check(pair()));
    await sleep(30);
    expect(go.calls).toHaveLength(2);
    all(go.calls[0]!, "write");
    expect(await first).toBe("write");
    await waitFor(() => go.calls.length === 3);
    expect(go.calls[2]!.pairs).toHaveLength(500);
    all(go.calls[1]!, "none");
    expect(await second).toBe("none");
    await waitFor(() => go.calls.length === 4);
    expect(go.calls[3]!.pairs).toHaveLength(100);
    all(go.calls[2]!, "write");
    all(go.calls[3]!, "write");
    expect(new Set(await Promise.all(many))).toEqual(new Set(["write"]));
  });

  test("the time limit includes the wait for a free call; a hung call gives its slot back", async () => {
    const go = manual();
    const ac = new AccessChecker(go, 1_000);
    const hung = [ac.check(pair())];
    await waitFor(() => go.calls.length === 1);
    hung.push(ac.check(pair()));
    await waitFor(() => go.calls.length === 2);
    await sleep(500);
    const t0 = Date.now();
    const queued = ac.check(pair()); // no call is free
    expect(await Promise.all(hung)).toEqual(["api_slow", "api_slow"]);
    expect(await queued).toBe("api_slow");
    expect(Date.now() - t0).toBeLessThan(1_400); // 1,000, not 500 in the queue + 1,000 for a call
    // Free again after the hung calls.
    await sleep(50);
    const n = go.calls.length;
    const last = pair();
    const answered = ac.check(last);
    await waitFor(() => go.calls.length > n);
    expect(go.calls.at(-1)!.pairs).toEqual([last]);
    all(go.calls.at(-1)!, "write");
    expect(await answered).toBe("write");
  });

  test("a failed call says why; an error nobody classified is a bad answer, logged as an error", async () => {
    const logs = captureLogs();
    try {
      const go = manual();
      const ac = new AccessChecker(go, 5_000);
      const cases = [
        [new CheckError("api_unreachable", "network"), "api_unreachable", "warn"],
        [new CheckError("api_slow", "503"), "api_slow", "warn"],
        [new CheckError("bad_answer", "401"), "bad_answer", "error"],
        [new Error("a bug in the client"), "bad_answer", "error"],
      ] as const;
      for (const [err, reason, level] of cases) {
        const n = go.calls.length;
        const p = pair();
        const asked = ac.check(p);
        await waitFor(() => go.calls.length > n);
        go.calls.at(-1)!.fail(err);
        expect(await asked).toBe(reason);
        const line = logs.lines.at(-1)!;
        expect(JSON.parse(line)).toMatchObject({ level, msg: "collab access check failed", reason, pairs: 1 });
        for (const id of Object.values(p)) expect(line).not.toContain(id);
      }
    } finally {
      logs.restore();
    }
  });
});
