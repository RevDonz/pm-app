/**
 * Remembers collab token `jti`s for `ttlMs` (65 s = token life 60 s + 5 s tolerance),
 * so a token is accepted at most once (§5.6.3). In memory only: a collab restart
 * forgets them, which is fine because a token also expires within 65 s.
 */
export class JtiCache {
  // Insertion order is expiry order (constant TTL, clock only moves forward),
  // so expired entries are always at the front.
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs = 65_000,
    private readonly max = 100_000,
  ) {}

  /**
   * True when `jti` was already seen within the TTL (a replay). Otherwise records
   * it and returns false. When the cache is full of live entries it returns true
   * (refuses) rather than forget a live jti: failing closed only blocks new
   * connections until entries expire, forgetting would allow a replay.
   */
  seen(jti: string, nowMs: number): boolean {
    this.sweep(nowMs);
    const until = this.entries.get(jti);
    if (until !== undefined && until > nowMs) return true;
    if (until !== undefined) this.entries.delete(jti);
    if (this.entries.size >= this.max) return true;
    this.entries.set(jti, nowMs + this.ttlMs);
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
