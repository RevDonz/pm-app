// The app-wide Content Security Policy (spec §5.0.7, G74; plan R12, R13; pre-flight 3a F-9).
// Used by src/proxy.ts on every document request; the root layout reads the nonce back with headers().

/** A plain `host[:port]` (DNS name, IPv4 or bracketed IPv6). Anything else adds no WebSocket source. */
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * The policy for one document. `host` is the request's Host (behind Caddy or nginx `Host $host` it is the
 * public DOMAIN), `secure` picks wss:// over ws:// (X-Forwarded-Proto https), `dev` adds 'unsafe-eval' to
 * script-src: React's dev build needs eval for its debugging aids, the production build does not.
 * A Host that is not a plain host[:port] is the client's own garbage: connect-src then stays 'self' only,
 * so nothing can be smuggled into the header.
 */
export function cspHeader(nonce: string, o: { host: string; secure: boolean; dev: boolean }): string {
  const ok = HOST.test(o.host);
  if (!ok && o.host !== "") warnRejectedHost(o.host);
  const ws = ok ? ` ${o.secure ? "wss" : "ws"}://${o.host}` : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${o.dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${ws}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Distinct rejected Host values already logged; capped so a client sending random Hosts cannot grow it or flood the log. */
const warnedHosts = new Set<string>();
const MAX_WARNED_HOSTS = 100;

/**
 * Server log, once per distinct value: a rejected Host means the page's WebSocket will be blocked (a proxy in
 * front that rewrites Host, or a client's garbage). JSON-quoted and cut to 120 characters so it cannot forge lines.
 */
function warnRejectedHost(host: string): void {
  const shown = host.slice(0, 120); // also the key: the set holds at most 100 short strings
  if (warnedHosts.has(shown) || warnedHosts.size >= MAX_WARNED_HOSTS) return;
  warnedHosts.add(shown);
  console.warn(`csp: Host ${JSON.stringify(shown)} is not a plain host[:port]; connect-src allows 'self' only`);
}

/**
 * The requester page's own policy (/r/*, next.config.ts). Nobody has a reason to frame the page: a framed
 * "Sudah sesuai" button invites clickjacking. The proxy's app policy replaces the next.config.ts header on
 * documents, so the proxy sends this one again as a second policy: both are enforced (R13).
 */
export const REQUESTER_CSP = "frame-ancestors 'none'";

/** Appends `extra` as another policy: in one header, policies are separated by a comma (CSP3 §2.2). */
export function withPolicy(policy: string, extra: string): string {
  return `${policy}, ${extra}`;
}

/** 16 random bytes, base64 (24 characters): a fresh nonce for every document. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
