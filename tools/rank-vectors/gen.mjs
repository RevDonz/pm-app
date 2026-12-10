// Generates api/internal/rank/testdata/vectors.json: [{a, b, want}] produced by
// the npm `fractional-indexing` library, which the web client uses. The Go
// port in api/internal/rank must reproduce every `want` byte for byte.
// "" encodes null (no bound). want "ERR" means the JS library throws.
// Deterministic: seeded PRNG, so re-running reproduces the same file.
import { generateKeyBetween } from "fractional-indexing";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../api/internal/rank/testdata/vectors.json",
);
// Random-phase iterations, independent of how many chain cases exist.
const RANDOM_CASES = 400;

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(0x70a11);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const cases = [];
const pool = new Set();
const SMALLEST = "A" + "0".repeat(26);
const nul = (s) => (s === "" ? null : s);

function add(a, b) {
  const want = generateKeyBetween(nul(a), nul(b));
  cases.push({ a, b, want });
  if (want !== SMALLEST) pool.add(want);
  return want;
}

// null/null
add("", "");

// append chains of 50: from the empty list, and from keys near integer
// boundaries / the largest integer (z + 26 z).
const maxInt = "z" + "z".repeat(26);
for (const start of ["", "az", "Zy", maxInt]) {
  let prev = start;
  if (start === "") prev = add("", "");
  for (let i = 0; i < 50; i++) prev = add(prev, "");
}

// prepend chains of 50: from the first key, and near boundaries / the
// smallest integer (A + 26 zeros, which is an invalid key by itself, so use
// the key right after it).
const minNext = "A" + "0".repeat(25) + "1";
for (const start of ["a0", "b00", "Zz", minNext]) {
  let next = start;
  for (let i = 0; i < 50; i++) {
    next = add("", next);
    // the library can return the reserved smallest integer itself (a key it
    // then refuses as input); stop the chain there.
    if (next === SMALLEST) break;
  }
}

// random pairs between existing keys (and one-sided bounds), growing the pool
const sortedPool = () => [...pool].sort();
for (let n = 0; n < RANDOM_CASES; n++) {
  const keys = sortedPool();
  const r = rnd();
  if (r < 0.1) {
    add(pick(keys), "");
  } else if (r < 0.2) {
    add("", pick(keys));
  } else {
    const i = Math.floor(rnd() * (keys.length - 1));
    const j = i + 1 + Math.floor(rnd() * Math.min(5, keys.length - 1 - i));
    add(keys[i], keys[j]);
  }
}

// Invalid. Equal pairs (a >= b) are the ones the JS library throws on; it
// silently swaps a > b, so those are covered by Go-only tests instead.
const invalid = [
  ["a0", "a0"],
  ["a1", "a1"],
  ["b00", "b00"],
  ["a1V", "a1V"],
  ["Zz", "Zz"],
  // malformed keys the library rejects
  ["a00", "a1"], // fractional part ends in the zero digit
  ["a1", "a10"], // upper bound ends in the zero digit
  ["", "a00"],
  ["a00", ""],
  ["!", ""], // invalid integer-part head
  ["", "0"],
  ["a1", "9z"],
  ["b0", ""], // shorter than the integer part its head demands
  ["", "c0"],
  ["A" + "0".repeat(26), ""], // the smallest integer is reserved
  ["", "A" + "0".repeat(26)],
];
for (const [a, b] of invalid) {
  let threw = false;
  try {
    generateKeyBetween(nul(a), nul(b));
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`expected JS to reject ${JSON.stringify([a, b])}`);
  cases.push({ a, b, want: "ERR" });
}

writeFileSync(OUT, JSON.stringify(cases, null, 1) + "\n");
console.log(`wrote ${cases.length} vectors (${invalid.length} invalid) to ${OUT}`);
