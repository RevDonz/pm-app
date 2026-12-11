// Ordering of the api's timestamps (updated_at, created_at).
//
// The api writes timestamptz in its process's zone ("2026-12-11T13:40:46.51123+07:00"
// on a WIB host), while stamps made in the browser are UTC ("…Z"). Comparing the
// strings orders different zones wrongly, so compare the instants they name.

/**
 * Milliseconds since the epoch, with the sub-millisecond digits Postgres writes
 * (microseconds) kept as the fraction: Date.parse stops at milliseconds, and two
 * writes in the same millisecond still have an order. NaN when it does not parse.
 */
export function instantOf(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return ms;
  const frac = /T\d\d:\d\d:\d\d\.\d{3}(\d+)/.exec(iso)?.[1];
  return frac ? ms + Number(`0.${frac}`) : ms;
}

/** Earlier first (negative when `a` is before `b`); a stamp that does not parse falls back to comparing the strings. */
export function compareInstant(a: string, b: string): number {
  const x = instantOf(a);
  const y = instantOf(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return a < b ? -1 : a > b ? 1 : 0;
  return x - y;
}
