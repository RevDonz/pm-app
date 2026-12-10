// Small celebration when the user's own move lands a card in Done.

export const CONFETTI_MIN_GAP_MS = 60_000;

export interface CelebrateInput {
  actorIsMe: boolean;
  /** Epoch ms of the last celebration, or null when there was none. */
  lastAt: number | null;
  now: number;
  reducedMotion: boolean;
}

/** Only my own move, at least 60 s after the last one, and never under reduced motion. */
export function shouldCelebrate({ actorIsMe, lastAt, now, reducedMotion }: CelebrateInput): boolean {
  if (!actorIsMe || reducedMotion) return false;
  return lastAt === null || now - lastAt >= CONFETTI_MIN_GAP_MS;
}

let lastAt: number | null = null;

/** Fires a small burst when allowed (throttled app-wide). The library loads lazily. */
export function celebrateIfAllowed(): void {
  if (typeof window === "undefined") return;
  const now = Date.now();
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!shouldCelebrate({ actorIsMe: true, lastAt, now, reducedMotion })) return;
  lastAt = now;
  void import("canvas-confetti").then(({ default: confetti }) => {
    confetti({
      particleCount: 40,
      spread: 60,
      startVelocity: 28,
      ticks: 120,
      origin: { y: 0.7 },
      disableForReducedMotion: true,
      zIndex: 80,
    });
  });
}
