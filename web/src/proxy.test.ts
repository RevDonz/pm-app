import { describe, expect, test } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "./proxy";

const matches = (url: string, headers?: Record<string, string>) => unstable_doesMiddlewareMatch({ config, url, headers });

describe("proxy matcher", () => {
  test("every document gets the policy, including paths that only start like a skipped one", () => {
    for (const url of ["/", "/login", "/r/abc", "/p/BIL?item=BIL-1", "/settings", "/apiary", "/wsx", "/_next/staticx", "/_next/imagex", "/favicon.icox"]) {
      expect(matches(url), url).toBe(true);
    }
  });

  test("the api, the WebSocket, static files and the favicon are skipped", () => {
    for (const url of ["/api", "/api/me", "/ws", "/_next/static/chunks/a.js", "/_next/image?url=%2Fa.png&w=64&q=75", "/favicon.ico"]) {
      expect(matches(url), url).toBe(false);
    }
  });

  test("only Next's own router prefetch is skipped, not a browser 'Purpose: prefetch' document", () => {
    expect(matches("/login", { "next-router-prefetch": "1" })).toBe(false);
    expect(matches("/login", { purpose: "prefetch" })).toBe(true);
    expect(matches("/login", { "sec-purpose": "prefetch" })).toBe(true);
  });
});
