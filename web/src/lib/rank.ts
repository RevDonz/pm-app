import { generateKeyBetween } from "fractional-indexing";

/**
 * A sort key strictly between `a` and `b` (either may be missing: start or end
 * of the list). fractional-indexing 3.4.0 is pinned: the server's Go port
 * (api/internal/rank) matches its vectors byte for byte.
 */
export function between(a?: string | null, b?: string | null): string {
  return generateKeyBetween(a || null, b || null);
}
