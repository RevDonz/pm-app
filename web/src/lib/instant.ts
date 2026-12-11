// Ordering of the api's timestamps (updated_at, created_at).
//
// The api writes timestamptz in its process's zone ("2026-12-11T13:40:46.51123+07:00"
// on a WIB host), while stamps made in the browser are UTC ("…Z"). Comparing the
// strings orders different zones wrongly, so compare the instants they name.

/**
 * Milliseconds since the epoch, with the sub-millisecond digits Postgres writes
 * (microseconds) kept as the fraction, so two writes in the same millisecond
 * still have an order. Date.parse truncates the fraction to milliseconds (it
 * does not round: ".5119" parses as .511), which is why adding the remaining
 * digits back gives the exact instant. NaN when it does not parse.
 */
export function instantOf(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return ms;
  const frac = /T\d\d:\d\d:\d\d\.\d{3}(\d+)/.exec(iso)?.[1];
  return frac ? ms + Number(`0.${frac}`) : ms;
}

/**
 * Earlier first (negative when `a` is before `b`). A stamp that does not parse
 * counts as -Infinity: before every real one and equal to any other bad one, so
 * the order stays total (callers break ties by id). Comparing such stamps as
 * text instead, while the others compare as instants, could make a sort
 * inconsistent.
 */
export function compareInstant(a: string, b: string): number {
  const at = (s: string) => {
    const t = instantOf(s);
    return Number.isNaN(t) ? -Infinity : t;
  };
  const x = at(a);
  const y = at(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
