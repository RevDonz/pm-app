import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, test } from "vitest";
import { JtiCache } from "../src/jti.js";
import { TokenError, verifyToken, type TokenErrorCode } from "../src/token.js";
import { claims, makeToken, randomSecret } from "./helpers.js";

const NOW = 1_800_000_000_000; // a whole second, so exp offsets are exact
const secret = Buffer.from(randomSecret(), "utf8");

function codeOf(fn: () => unknown): TokenErrorCode {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TokenError);
    return (e as TokenError).code;
  }
  throw new Error("verifyToken accepted the token");
}

describe("verifyToken", () => {
  test("verifyToken accepts a token built like the Go side (node:crypto HMAC over 'v1.<payload>', base64url)", () => {
    const c = claims(NOW);
    const got = verifyToken(makeToken(c, secret), secret, `page:${c.pid}`, NOW, new JtiCache());
    expect(got).toEqual(c);

    // Field order in the JSON does not matter; the MAC covers the exact bytes sent.
    const reordered = { jti: c.jti, exp: c.exp, m: "r", sid: c.sid, uid: c.uid, prj: c.prj, pid: c.pid };
    const jti2 = { ...reordered, jti: randomBytes(16).toString("base64url") };
    expect(verifyToken(makeToken(jti2, secret), secret, `page:${c.pid}`, NOW, new JtiCache()).m).toBe("r");

    // Another secret's MAC is refused.
    const other = Buffer.from(randomSecret(), "utf8");
    expect(codeOf(() => verifyToken(makeToken(c, other), secret, `page:${c.pid}`, NOW, new JtiCache()))).toBe(
      "bad_signature",
    );
  });

  test("a bad MAC on a payload that is not JSON → bad_signature, never a SyntaxError", () => {
    const payload = Buffer.from("{not json", "utf8").toString("base64url");
    const mac = randomBytes(32).toString("base64url");
    expect(codeOf(() => verifyToken(`v1.${payload}.${mac}`, secret, "page:x", NOW, new JtiCache()))).toBe(
      "bad_signature",
    );
    // A correctly signed payload that is not JSON (or not the claim shape) is bad_format, still no SyntaxError.
    const signing = `v1.${payload}`;
    const good = createHmac("sha256", secret).update(signing).digest("base64url");
    expect(codeOf(() => verifyToken(`${signing}.${good}`, secret, "page:x", NOW, new JtiCache()))).toBe("bad_format");
    const wrongShape = makeToken({ ...claims(NOW), m: "admin" }, secret);
    expect(codeOf(() => verifyToken(wrongShape, secret, "page:x", NOW, new JtiCache()))).toBe("bad_format");
    const notUuid = makeToken({ ...claims(NOW), pid: "../etc" }, secret);
    expect(codeOf(() => verifyToken(notUuid, secret, "page:../etc", NOW, new JtiCache()))).toBe("bad_format");
    // Structure errors.
    for (const raw of ["", "v1", "v1.a", "v2.a.b", "v1.a.b.c", `v1..${good}`, "x".repeat(5000)]) {
      expect(codeOf(() => verifyToken(raw, secret, "page:x", NOW, new JtiCache()))).toBe("bad_format");
    }
  });

  test("a MAC of another length → bad_signature", () => {
    const c = claims(NOW);
    const token = makeToken(c, secret);
    const [v, payload, mac] = token.split(".");
    const doc = `page:${c.pid}`;
    for (const m of [mac!.slice(0, -1), `${mac}A`, mac!.slice(0, 22), randomBytes(64).toString("base64url"), `${mac}=`]) {
      expect(codeOf(() => verifyToken(`${v}.${payload}.${m}`, secret, doc, NOW, new JtiCache()))).toBe("bad_signature");
    }
    // A truncated HMAC that matches the real prefix is still refused.
    const full = Buffer.from(mac!, "base64url");
    const half = full.subarray(0, 16).toString("base64url");
    expect(codeOf(() => verifyToken(`${v}.${payload}.${half}`, secret, doc, NOW, new JtiCache()))).toBe("bad_signature");
  });

  test("exp 6 s in the past → expired; 4 s in the past → accepted", () => {
    const sec = NOW / 1000;
    const old = claims(NOW, { exp: sec - 6 });
    expect(codeOf(() => verifyToken(makeToken(old, secret), secret, `page:${old.pid}`, NOW, new JtiCache()))).toBe(
      "expired",
    );
    const recent = claims(NOW, { exp: sec - 4 });
    expect(verifyToken(makeToken(recent, secret), secret, `page:${recent.pid}`, NOW, new JtiCache()).jti).toBe(
      recent.jti,
    );
    // exp further ahead than a Go token can be (60 s + 5 s tolerance) is refused: the
    // 65 s jti window would not cover its whole life.
    const far = claims(NOW, { exp: sec + 66 });
    expect(codeOf(() => verifyToken(makeToken(far, secret), secret, `page:${far.pid}`, NOW, new JtiCache()))).toBe(
      "bad_format",
    );
    const edge = claims(NOW, { exp: sec + 65 });
    expect(() => verifyToken(makeToken(edge, secret), secret, `page:${edge.pid}`, NOW, new JtiCache())).not.toThrow();
  });

  test("pid of another page → wrong_document", () => {
    const c = claims(NOW);
    const other = claims(NOW).pid;
    const jti = new JtiCache();
    expect(codeOf(() => verifyToken(makeToken(c, secret), secret, `page:${other}`, NOW, jti))).toBe("wrong_document");
    expect(codeOf(() => verifyToken(makeToken(c, secret), secret, c.pid, NOW, jti))).toBe("wrong_document");
    expect(codeOf(() => verifyToken(makeToken(c, secret), secret, `page:${c.pid.toUpperCase()}`, NOW, jti))).toBe(
      "wrong_document",
    );
    // A refusal before the jti check does not burn the jti.
    expect(verifyToken(makeToken(c, secret), secret, `page:${c.pid}`, NOW, jti).pid).toBe(c.pid);
  });

  test("the same jti twice within 65 s → replayed; after 65 s accepted (fake clock)", () => {
    const jti = new JtiCache();
    const c = claims(NOW);
    const token = makeToken(c, secret);
    const doc = `page:${c.pid}`;
    verifyToken(token, secret, doc, NOW, jti);
    expect(codeOf(() => verifyToken(token, secret, doc, NOW + 1, jti))).toBe("replayed");
    // A different token carrying the same jti is a replay too.
    const sameJti = makeToken({ ...claims(NOW), jti: c.jti }, secret);
    const c2 = JSON.parse(Buffer.from(sameJti.split(".")[1]!, "base64url").toString());
    expect(codeOf(() => verifyToken(sameJti, secret, `page:${c2.pid}`, NOW + 64_999, jti))).toBe("replayed");

    // The cache itself, on a fake clock.
    const cache = new JtiCache();
    expect(cache.seen("a", 0)).toBe(false);
    expect(cache.seen("a", 64_999)).toBe(true);
    expect(cache.seen("a", 65_000)).toBe(false); // forgotten after 65 s, then remembered again
    expect(cache.seen("a", 65_001)).toBe(true);

    // The cache is bounded: expired entries are swept, and a cache full of live entries
    // refuses (fails closed) instead of forgetting a live jti.
    const small = new JtiCache(1_000, 3);
    expect([small.seen("x1", 0), small.seen("x2", 0), small.seen("x3", 0)]).toEqual([false, false, false]);
    expect(small.seen("x4", 10)).toBe(true); // full of live entries
    expect(small.seen("x1", 10)).toBe(true); // still remembered
    expect(small.seen("x4", 1_000)).toBe(false); // x1..x3 expired and swept
    expect(small.size).toBeLessThanOrEqual(3);
  });

  test("a jti is kept until its token's exp + 5 s even past the 65 s TTL (no replay at +65…+70 s)", () => {
    const sec = NOW / 1000;
    const c = claims(NOW, { exp: sec + 65 }); // the latest exp still accepted
    const token = makeToken(c, secret);
    const doc = `page:${c.pid}`;
    const jti = new JtiCache();
    verifyToken(token, secret, doc, NOW, jti);
    for (const t of [NOW + 65_000, NOW + 67_000, NOW + 70_000]) {
      expect(codeOf(() => verifyToken(token, secret, doc, t, jti)), String(t - NOW)).toBe("replayed");
    }
    expect(codeOf(() => verifyToken(token, secret, doc, NOW + 70_001, jti))).toBe("expired");
    // The cache keeps an entry for the later of TTL and untilMs.
    const cache = new JtiCache();
    cache.seen("b", 0, 10_000); // shorter than the TTL: the TTL wins
    expect(cache.seen("b", 64_999)).toBe(true);
    cache.seen("c", 0, 70_001);
    expect(cache.seen("c", 70_000)).toBe(true);
    expect(cache.seen("c", 70_001)).toBe(false);
  });
});
