import { describe, expect, it } from "vitest";
import { CONFETTI_MIN_GAP_MS, shouldCelebrate } from "./confetti";

const base = { actorIsMe: true, lastAt: null as number | null, now: 1_000_000, reducedMotion: false };

describe("shouldCelebrate", () => {
  it("only own, 60s throttle, respects reduced motion", () => {
    expect(shouldCelebrate(base)).toBe(true);
    // someone else's move never celebrates
    expect(shouldCelebrate({ ...base, actorIsMe: false })).toBe(false);
    // throttle: strictly less than 60 s since the last one is blocked, exactly 60 s is allowed
    expect(CONFETTI_MIN_GAP_MS).toBe(60_000);
    expect(shouldCelebrate({ ...base, lastAt: base.now - 59_999 })).toBe(false);
    expect(shouldCelebrate({ ...base, lastAt: base.now - 60_000 })).toBe(true);
    expect(shouldCelebrate({ ...base, lastAt: base.now - 600_000 })).toBe(true);
    // reduced motion wins over everything
    expect(shouldCelebrate({ ...base, reducedMotion: true })).toBe(false);
    expect(shouldCelebrate({ ...base, reducedMotion: true, lastAt: 0 })).toBe(false);
  });
});
