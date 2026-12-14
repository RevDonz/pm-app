import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { JtiCache } from "../src/jti.js";
import { verifyToken, type Claims } from "../src/token.js";

// The vector is written by the Go side (3b T6) and checked there too: both
// programs must agree on the bytes of a token (P7).
const VECTOR = new URL("../../api/internal/pages/testdata/collab-token-vector.json", import.meta.url);

test("the Go token vector (api/internal/pages/testdata/collab-token-vector.json) verifies with its secret and document at its exp", () => {
  const v = JSON.parse(readFileSync(VECTOR, "utf8")) as { secret: string; claims: Claims; token: string };
  const secret = Buffer.from(v.secret, "utf8");
  const document = `page:${v.claims.pid}`;
  const at = v.claims.exp * 1000;

  expect(verifyToken(v.token, secret, document, at, new JtiCache())).toEqual(v.claims);

  // And only with them.
  expect(() => verifyToken(v.token, Buffer.from(`${v.secret}x`, "utf8"), document, at, new JtiCache())).toThrow("bad_signature");
  expect(() => verifyToken(v.token, secret, `page:${v.claims.prj}`, at, new JtiCache())).toThrow("wrong_document");
  expect(() => verifyToken(v.token, secret, document, at + 5_001, new JtiCache())).toThrow("expired");
});
