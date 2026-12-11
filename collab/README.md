# collab

Realtime editing service for Halaman: Hocuspocus + Yjs on Node 22. It has no
database access and talks to the Go api only through the api's internal
listener (`API_INTERNAL_URL`, `POST /internal/collab/{load,store,check}`).
Spec: `docs/superpowers/specs/2026-12-12-fase-3-design.md` §5.6.3, §5.6.4 and §5.6.7.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `1234` | WebSocket, path `/collab` only; `Origin` must equal `BASE_URL` |
| `BIND` | `127.0.0.1` | WebSocket listen address. A wildcard (`0.0.0.0`, `::`, `::ffff:0.0.0.0` …) is refused unless `NODE_ENV=production` |
| `INTERNAL_PORT` | `1235` | Go → collab control and `/healthz`; must differ from `PORT` |
| `INTERNAL_BIND` | `127.0.0.1` | Never a wildcard, in any environment (G85) |
| `API_INTERNAL_URL` | required | e.g. `http://127.0.0.1:8790` |
| `BASE_URL` | required | the app origin, e.g. `http://localhost:8780` |
| `TRUSTED_PROXIES` | `127.0.0.1/32,::1/128,172.16.0.0/12` | only these peers' `X-Forwarded-For` is read |
| `COLLAB_TOKEN_SECRET`, `COLLAB_TO_API_SECRET`, `API_TO_COLLAB_SECRET` | required | each ≥ 32 bytes, pairwise different, not `ganti-…` |

## Notes for operators and later tasks

- **Token replay protection is memory-only.** Each token `jti` is remembered
  until its token can no longer be accepted (`exp` + 5 s, at least 65 s). A
  collab restart forgets them, so a token captured within its ≤ 65 s life could
  be used once more right after a restart. The spec accepts this: tokens are
  short-lived, bound to one page and to a live grant, and are only sent over the
  same-origin WebSocket.
- **Production image (T18):** install with `npm ci --omit=dev --ignore-scripts`
  (no dev dependencies, no install scripts), build with `npm run build`, run
  `node dist/index.js`. Set `BIND=0.0.0.0` with `NODE_ENV=production` so Caddy
  can reach the WebSocket port on `collab_edge`; `INTERNAL_BIND` stays the
  container's `collab`-network address.
- The web provider must keep Hocuspocus `sessionAwareness` off: collab only
  accepts document names `page:<uuid>` and closes anything else with 4400.

## Development

```sh
npm ci
npx vitest run     # tests
npx tsc --noEmit   # types (src and test)
npm run build      # dist/
```
