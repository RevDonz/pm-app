import { describe, expect, test, vi } from "vitest";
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
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); // the warning has its own tests below
    try {
      for (const host of ["", "evil.test; script-src *", "a b", "x.test/path", "user@x.test", "*"]) {
        const v = cspHeader(N, { host, secure: false, dev: false });
        expect(v).toContain("connect-src 'self'; object-src");
        expect(v.split(";").length).toBe(9);
      }
    } finally {
      warn.mockRestore();
    }
    expect(cspHeader(N, { host: "[::1]:8780", secure: false, dev: false })).toContain("connect-src 'self' ws://[::1]:8780;");
    expect(cspHeader(N, { host: "PM.Example.com", secure: true, dev: false })).toContain("connect-src 'self' wss://PM.Example.com;");
  });
});

describe("rejected Host warning", () => {
  test("a rejected non-empty Host is logged once per distinct value, quoted and cut short; an empty one is not", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const bad = "rejected.test; script-src *";
      cspHeader(N, { host: bad, secure: false, dev: false });
      cspHeader(N, { host: bad, secure: false, dev: false });
      cspHeader(N, { host: "", secure: false, dev: false });
      cspHeader(N, { host: "localhost:8780", secure: false, dev: false });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(JSON.stringify(bad));
      expect(warn.mock.calls[0][0]).toContain("connect-src");

      cspHeader(N, { host: `x\n${"y".repeat(500)}`, secure: false, dev: false });
      expect(warn).toHaveBeenCalledTimes(2);
      const line = String(warn.mock.calls[1][0]);
      expect(line).not.toContain("\n"); // JSON-quoted: a raw newline cannot forge a log line
      expect(line.length).toBeLessThan(300);
      // Two long values that differ only past the cut are one entry: the set keeps the cut value.
      cspHeader(N, { host: `x\n${"y".repeat(500)}z`, secure: false, dev: false });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("after 100 distinct rejected values it stops warning (bounded memory, no log flood)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 300; i++) cspHeader(N, { host: `flood ${i}`, secure: false, dev: false });
      expect(warn.mock.calls.length).toBeLessThanOrEqual(100);
      expect(warn.mock.calls.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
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
