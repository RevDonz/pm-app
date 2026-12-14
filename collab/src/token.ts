import { createHmac, timingSafeEqual } from "node:crypto";
import type { JtiCache } from "./jti.js";

/** The collab token claims issued by Go (§5.6.3, P7). */
export type Claims = {
  pid: string;
  prj: string;
  uid: string;
  sid: string;
  m: "w" | "r";
  /** Unix seconds. */
  exp: number;
  jti: string;
};

export type TokenErrorCode = "bad_format" | "bad_signature" | "expired" | "wrong_document" | "replayed";

/** Every refusal closes the connection with 4401; `code` is for the log only. */
export class TokenError extends Error {
  constructor(readonly code: TokenErrorCode) {
    super(`collab token refused: ${code}`);
    this.name = "TokenError";
  }
}

/** Tolerance on `exp`, both for expiry and for an `exp` too far ahead (clock skew). */
export const EXP_TOLERANCE_MS = 5_000;
/** A Go token lives 60 s; the 65 s jti window covers exactly that plus the tolerance. */
const MAX_LIFETIME_MS = 60_000;
/** Generous upper bound on a token (its payload is ~250 bytes). */
const MAX_TOKEN_LENGTH = 2_048;

const B64URL = /^[A-Za-z0-9_-]+$/;
/** 32 bytes of HMAC-SHA256 as unpadded base64url. */
const MAC_B64URL = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 16 random bytes as unpadded base64url. */
const JTI = /^[A-Za-z0-9_-]{22}$/;

/**
 * Verifies a collab token in the order of §5.6.3: structure, HMAC (constant-time,
 * before any JSON is parsed), claim shape, `exp` (5 s tolerance), document name
 * `page:<pid>`, then the jti replay window. The jti is recorded only when every
 * other check passed. Throws TokenError; never anything else.
 */
export function verifyToken(raw: string, secret: Buffer, documentName: string, nowMs: number, jti: JtiCache): Claims {
  if (typeof raw !== "string" || raw.length > MAX_TOKEN_LENGTH) throw new TokenError("bad_format");
  const parts = raw.split(".");
  if (parts.length !== 3) throw new TokenError("bad_format");
  const [version, payload, mac] = parts as [string, string, string];
  if (version !== "v1" || !B64URL.test(payload)) throw new TokenError("bad_format");

  // The MAC: a malformed or wrong-length MAC is a bad signature, like a wrong one.
  const expected = createHmac("sha256", secret).update(`${version}.${payload}`, "ascii").digest();
  if (!MAC_B64URL.test(mac)) throw new TokenError("bad_signature");
  const given = Buffer.from(mac, "base64url");
  // Canonical encoding only (no variant in the unused low bits of the last character).
  if (given.toString("base64url") !== mac) throw new TokenError("bad_signature");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new TokenError("bad_signature");

  // Only a payload Go signed is parsed.
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new TokenError("bad_format");
  }
  const claims = asClaims(parsed);
  if (!claims) throw new TokenError("bad_format");

  const expMs = claims.exp * 1000;
  if (nowMs > expMs + EXP_TOLERANCE_MS) throw new TokenError("expired");
  // Go never issues more than 60 s ahead (clock skew within the tolerance is fine).
  // The brief's code list has no dedicated code for this, so it is bad_format:
  // such a token is not one Go would issue.
  if (expMs > nowMs + MAX_LIFETIME_MS + EXP_TOLERANCE_MS) throw new TokenError("bad_format");

  if (documentName !== `page:${claims.pid}`) throw new TokenError("wrong_document");
  // Remember the jti for as long as the token itself is accepted (through
  // exp + tolerance, inclusive), at least the cache TTL: no replay window between.
  if (jti.seen(claims.jti, nowMs, expMs + EXP_TOLERANCE_MS + 1)) throw new TokenError("replayed");
  return claims;
}

function asClaims(v: unknown): Claims | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const ids = [o.pid, o.prj, o.uid, o.sid];
  if (!ids.every((id) => typeof id === "string" && UUID.test(id))) return null;
  if (o.m !== "w" && o.m !== "r") return null;
  if (typeof o.exp !== "number" || !Number.isSafeInteger(o.exp) || o.exp <= 0) return null;
  if (typeof o.jti !== "string" || !JTI.test(o.jti)) return null;
  return {
    pid: o.pid as string,
    prj: o.prj as string,
    uid: o.uid as string,
    sid: o.sid as string,
    m: o.m,
    exp: o.exp,
    jti: o.jti,
  };
}
