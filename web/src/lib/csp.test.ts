import { describe, expect, test } from "vitest";
import { cspHeader, newNonce, REQUESTER_CSP, withPolicy } from "./csp";

const N = "AAAAAAAAAAAAAAAAAAAAAA==";

describe("cspHeader", () => {
  test("cspHeader matches the spec directive list, ws:// for http and wss:// for https", () => {
    // Spec §5.0.7 (G74), with connect-src from the request's Host (R12, 3a F-9).
    expect(cspHeader(N, { host: "pm.example.com", secure: true, dev: false })).toBe(
      `default-src 'self'; script-src 'self' 'nonce-${N}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
        `connect-src 'self' wss://pm.example.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    );
    expect(cspHeader(N, { host: "localhost:8780", secure: false, dev: false })).toBe(
      `default-src 'self'; script-src 'self' 'nonce-${N}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
        `connect-src 'self' ws://localhost:8780; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    );
  });

  test("'unsafe-eval' only in dev", () => {
    const dev = cspHeader(N, { host: "localhost:8780", secure: false, dev: true });
    const prod = cspHeader(N, { host: "localhost:8780", secure: false, dev: false });
    expect(dev).toContain(`script-src 'self' 'nonce-${N}' 'unsafe-eval';`);
    expect(prod).not.toContain("unsafe-eval");
    // Nothing else differs between the two.
    expect(dev.replace(" 'unsafe-eval'", "")).toBe(prod);
  });

  test("a Host that is not a plain host[:port] adds no WebSocket source", () => {
    // The Host header is the client's; a value with spaces or ';' must not smuggle sources or directives in.
    for (const host of ["", "evil.test; script-src *", "a b", "x.test/path", "user@x.test", "*"]) {
      const v = cspHeader(N, { host, secure: false, dev: false });
      expect(v).toContain("connect-src 'self'; object-src");
      expect(v.split(";").length).toBe(9);
    }
    expect(cspHeader(N, { host: "[::1]:8780", secure: false, dev: false })).toContain("connect-src 'self' ws://[::1]:8780;");
    expect(cspHeader(N, { host: "PM.Example.com", secure: true, dev: false })).toContain("connect-src 'self' wss://PM.Example.com;");
  });
});

describe("withPolicy", () => {
  test("the requester policy rides along as a second, comma-separated policy", () => {
    const app = cspHeader(N, { host: "localhost:8780", secure: false, dev: false });
    expect(app).not.toContain(","); // a comma would split the app policy itself
    expect(withPolicy(app, REQUESTER_CSP).split(", ")).toEqual([app, "frame-ancestors 'none'"]);
  });
});

describe("newNonce", () => {
  test("newNonce: 24 base64 chars, different every call", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const n = newNonce();
      expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(n).toHaveLength(24);
      seen.add(n);
    }
    expect(seen.size).toBe(200);
  });
});
