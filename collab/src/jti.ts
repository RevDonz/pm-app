/**
 * Remembers collab token `jti`s for `ttlMs` (65 s = token life 60 s + 5 s tolerance),
 * so a token is accepted at most once (§5.6.3). In memory only: a collab restart
 * forgets them, which is fine because a token also expires within 65 s.
 */
export class JtiCache {
  // Insertion order is close to expiry order (constant TTL, clock only moves
  // forward; `untilMs` extends an entry by at most a few seconds, see verifyToken),
  // so the sweep from the front finds expired entries; one stuck behind a later
  // entry is only cleaned up a little later, `seen` stays exact either way.
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs = 65_000,
    private readonly max = 100_000,
  ) {}

  /**
   * True when `jti` was already seen and is still remembered (a replay).
   * Otherwise records it until the later of `nowMs + ttlMs` and `untilMs` (the
   * last instant its token is still accepted, so a token can never outlive its
   * jti) and returns false. When the cache is full of live entries it returns
   * true (refuses) rather than forget a live jti: failing closed only blocks new
   * connections until entries expire, forgetting would allow a replay.
   */
  seen(jti: string, nowMs: number, untilMs = 0): boolean {
    this.sweep(nowMs);
    const until = this.entries.get(jti);
    if (until !== undefined && until > nowMs) return true;
    if (until !== undefined) this.entries.delete(jti);
    if (this.entries.size >= this.max) return true;
    this.entries.set(jti, Math.max(nowMs + this.ttlMs, untilMs));
    return false;
  }

  get size(): number {
    return this.entries.size;
  }

  private sweep(nowMs: number): void {
    for (const [jti, until] of this.entries) {
      if (until > nowMs) break;
      this.entries.delete(jti);
    }
  }
}
