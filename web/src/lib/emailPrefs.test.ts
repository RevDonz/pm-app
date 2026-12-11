import { describe, expect, test } from "vitest";
import { createSaveQueue, DEFAULT_EMAIL_KINDS, EMAIL_KINDS, toggleKind, type EmailKind } from "./emailPrefs";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("emailPrefs", () => {
  test("toggleKind keeps canonical order and has no duplicates", () => {
    expect(EMAIL_KINDS.map((k) => k.kind)).toEqual(["assigned", "mentioned", "commented", "requester_replied", "status_changed"]);
    expect(DEFAULT_EMAIL_KINDS).toEqual(["assigned", "mentioned", "requester_replied"]);
    expect(toggleKind(["status_changed", "assigned"], "mentioned", true)).toEqual(["assigned", "mentioned", "status_changed"]);
    expect(toggleKind(["assigned", "mentioned"], "assigned", true)).toEqual(["assigned", "mentioned"]);
    expect(toggleKind(["assigned", "mentioned"], "assigned", false)).toEqual(["mentioned"]);
    expect(toggleKind([], "assigned", false)).toEqual([]);
  });

  test("save queue: three quick toggles send at most two PATCHes, the last with the newest set; saving() is true until the last settles", async () => {
    const calls: Array<{ kinds: EmailKind[]; d: ReturnType<typeof deferred<EmailKind[]>> }> = [];
    const q = createSaveQueue((kinds) => {
      const d = deferred<EmailKind[]>();
      calls.push({ kinds, d });
      return d.promise;
    }, DEFAULT_EMAIL_KINDS);
    let notified = 0;
    q.subscribe(() => notified++);
    expect(q.saving()).toBe(false);

    q.push(["assigned"]);
    q.push(["assigned", "commented"]);
    q.push(["assigned", "commented", "status_changed"]);
    expect(calls).toHaveLength(1);
    expect(q.saving()).toBe(true);

    calls[0].d.resolve(["assigned"]);
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1].kinds).toEqual(["assigned", "commented", "status_changed"]);
    expect(q.saving()).toBe(true); // no flicker between the two requests

    calls[1].d.resolve(calls[1].kinds);
    await tick();
    expect(q.saving()).toBe(false);
    expect(q.confirmed()).toEqual(["assigned", "commented", "status_changed"]);
    expect(notified).toBeGreaterThan(0);
  });

  test("save queue: a failure restores the last confirmed set", async () => {
    const results: Array<() => Promise<EmailKind[]>> = [
      () => Promise.resolve(["assigned"]),
      () => Promise.reject(new Error("boom")),
    ];
    const q = createSaveQueue(() => results.shift()!(), DEFAULT_EMAIL_KINDS);
    q.push(["assigned"]);
    await tick();
    expect(q.confirmed()).toEqual(["assigned"]);
    q.push([]);
    await tick();
    expect(q.saving()).toBe(false);
    expect(q.confirmed()).toEqual(["assigned"]);
    expect(q.failed()).toBe(true);
  });
});
