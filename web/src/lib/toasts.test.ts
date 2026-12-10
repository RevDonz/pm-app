import { describe, expect, test } from "vitest";
import { createToastQueue } from "./toasts";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("toast queue", () => {
  test("toasts: own actions ignored, max 3, merge within 2s, expire after 4s", () => {
    const c = clock();
    const q = createToastQueue({ now: c.now, selfId: "me" });

    // Own actor ignored.
    q.push({ actorId: "me", actorName: "Saya", text: "memindahkan BIL-1" });
    expect(q.visible()).toEqual([]);

    // Same actor within 2000 ms merges.
    q.push({ actorId: "a", actorName: "Ani", text: "memindahkan BIL-1" });
    c.advance(1500);
    q.push({ actorId: "a", actorName: "Ani", text: "mengubah BIL-2" });
    expect(q.visible()).toHaveLength(1);
    expect(q.visible()[0].text).toBe("Ani membuat 2 perubahan");
    c.advance(1999);
    q.push({ actorId: "a", actorName: "Ani", text: "mengubah BIL-3" });
    expect(q.visible()[0].text).toBe("Ani membuat 3 perubahan");

    // Outside the window: a new toast.
    c.advance(2001);
    q.push({ actorId: "a", actorName: "Ani", text: "Ani menghapus BIL-4" });
    expect(q.visible().map((t) => t.text)).toEqual(["Ani membuat 3 perubahan", "Ani menghapus BIL-4"]);

    // Max 3 visible: the oldest goes.
    q.push({ actorId: "b", actorName: "Budi", text: "mengubah BIL-5" });
    q.push({ actorId: "c", actorName: "Citra", text: "mengubah BIL-6" });
    const texts = q.visible().map((t) => t.text);
    expect(texts).toHaveLength(3);
    expect(texts).not.toContain("Ani membuat 3 perubahan");

    // Each expires 4000 ms after its last update.
    c.advance(3999);
    expect(q.visible()).toHaveLength(3);
    c.advance(1);
    expect(q.visible()).toEqual([]);
  });

  test("pause on hover freezes expiry until resumed", () => {
    const c = clock();
    const q = createToastQueue({ now: c.now, selfId: "me" });
    q.push({ actorId: "a", actorName: "Ani", text: "mengubah BIL-1" });
    c.advance(3000);
    q.pause();
    c.advance(60_000);
    expect(q.visible()).toHaveLength(1);
    expect(q.msUntilNextExpiry()).toBeNull();
    q.resume();
    expect(q.msUntilNextExpiry()).toBe(1000);
    c.advance(999);
    expect(q.visible()).toHaveLength(1);
    c.advance(1);
    expect(q.visible()).toHaveLength(0);
  });

  test("dismiss removes a toast and notifies subscribers", () => {
    const c = clock();
    const q = createToastQueue({ now: c.now });
    let calls = 0;
    q.subscribe(() => calls++);
    q.setSelf("me");
    q.push({ actorId: "me", actorName: "Saya", text: "x" });
    q.push({ actorId: "a", actorName: "Ani", text: "mengubah BIL-1" });
    const [t] = q.visible();
    q.dismiss(t.id);
    expect(q.visible()).toEqual([]);
    expect(calls).toBe(2);
  });
});
