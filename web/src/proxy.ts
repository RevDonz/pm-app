import { NextResponse, type NextRequest } from "next/server";
import { cspHeader, newNonce, REQUESTER_CSP, withPolicy } from "@/lib/csp";

/**
 * The app-wide nonce CSP (spec §5.0.7, G74; plan R12). Every document gets a fresh nonce: Next reads it back
 * from the request's Content-Security-Policy and puts it on its own scripts; the root layout puts it on the
 * theme script (x-nonce). connect-src allows the WebSocket on the request's Host — ws:// in plain http
 * (dev, e2e), wss:// when the proxy in front says the browser used https (X-Forwarded-Proto). `next dev`
 * also needs 'unsafe-eval' (React's dev tooling); the production build does not get it.
 * /r/* and /s/* keep their stricter next.config.ts headers as a second, also enforced, policy (R13).
 */
export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const policy = cspHeader(nonce, {
    host: request.headers.get("host") ?? "",
    secure: proto ? proto === "https" : request.nextUrl.protocol === "https:",
    dev: process.env.NODE_ENV === "development",
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  // A header set here replaces the next.config.ts one: the public token pages get theirs back as a second policy.
  const isPublic = /^\/[rs]\//.test(request.nextUrl.pathname);
  response.headers.set("Content-Security-Policy", isPublic ? withPolicy(policy, REQUESTER_CSP) : policy);
  return response;
}

export const config = {
  matcher: [
    // Documents only: not the api or the WebSocket (Caddy sends those to Go anyway), not static files, not the
    // favicon — each skip anchored, so /apiary or /_next/staticx still get the policy. Next's own router prefetch
    // (an RSC payload, no scripts to allow) is skipped too; a browser document prefetch ("Purpose: prefetch")
    // is not, since that HTML may be shown later and must carry the policy.
    {
      source: "/((?!api(?:/|$)|ws$|_next/static/|_next/image$|favicon\\.ico$).*)",
      missing: [{ type: "header", key: "next-router-prefetch" }],
    },
  ],
};
