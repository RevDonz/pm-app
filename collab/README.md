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
| `INTERNAL_BIND` | `127.0.0.1` | Never a wildcard, in any environment (G85); outside loopback it must differ from `BIND` |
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
  `node --max-old-space-size=256 dist/index.js` under `mem_limit: 512m` (heap
  limit 448 MiB, connection gate ≈ 314 MiB). Health check: `node dist/healthcheck.js`. Set `BIND=0.0.0.0` with `NODE_ENV=production` so Caddy
  can reach the WebSocket port on `collab_edge`; `INTERNAL_BIND` stays the
  container's `collab`-network address.
- The web provider must keep Hocuspocus `sessionAwareness` off: collab only
  accepts document names `page:<uuid>` and closes anything else with 4400.

## Access changes, limits and signals

- **Re-check order (controller ruling).** A re-check that Go triggers
  (`POST /internal/recheck {project_id}`) checks and closes first, then stores the
  pages' pending changes. Go deletes the user's grants **before** it calls
  recheck (T6/T9 must keep that order), so a store before the check would only get
  `403 no_grant`. A revoked writer's last unsaved edits therefore stay retained
  (≤ 15 min, then given up with an error log) and are saved as soon as another
  writer opens the page (the new load takes the retained copy over). The
  periodic 60 s re-check stores first, then checks.
- **Every connect is checked with Go** (`check` of its page, user and session),
  after the token and before any per-user, document or memory limit, so a saved
  token does not outlive a revocation whose push was lost. `none`, or `read` for
  a write token → 4403: the client fetches a new token (a read token when the
  project was archived). The answer is asked for again when a
  recheck/disconnect/evict that concerns the connection arrives meanwhile, also
  while its document loads (before it is attached).
- **No answer from Go.** Unreachable (no connection, 502, 504: log reason
  `api_unreachable`) or slow (no answer within 2 s, queueing included, or 503:
  `api_slow`): the connection is accepted, so a short api restart locks nobody
  out, and asked about again every 5 s until Go answers. If its token is older
  than a revocation collab heard of in the last 65 s (≤ 5 s slack) → 4503.
  Anything else (401 = wrong secret, 400, 500, a malformed answer: `bad_answer`,
  logged as an error) → always 4503; a connection accepted earlier without an
  answer is closed 4503 after 30 s of nothing but bad answers.
- **Load on Go:** connects share check calls, at most 2 in flight (Go has 4 slots
  for load and check). A socket with a valid token counts toward its user's 10
  from then on and no longer against the pre-auth sockets per IP and in all; the
  5 s, 8 messages and 64 KiB limits run until it is admitted.
- **Limits** (`src/limits.ts`): pre-auth 5 s, 8 messages, 64 KiB, 5 sockets per IP
  (IPv6 per /64; the spec's 20 lowered by ruling), 100 in all; 10 sockets and 20
  documents per user; 500 sockets per process; 30 messages/s and 4 MiB/min per
  socket; 1 MiB per message; 2 MiB per document (checked before an update is
  applied); awareness 4 KiB and 5 updates/s; 300 documents in memory (retained
  included), 128 MiB unsaved; heap gate 0.7 × V8's heap limit.
- **Stateless messages to the web:** `saved {content_rev}`, `save_failing`,
  `save_rejected`, `page_full` (the page is full: no more updates are accepted)
  and `page_busy` (the page is near 2 MiB and was measured less than a second
  ago: this update was not applied; it may fit after the next measurement).
- **The page always fits the schema** (`src/repair.ts`, `src/schema.ts`). A browser
  stops editing while a page holds something its editor does not know, and some
  shapes crash it, so collab mends the page in the same turn in which it applies an
  update: the others get both as one change.
  - Kept in place: marks that may not be there go, an item or quote without its
    paragraph gets an empty one, an empty list goes.
  - Moved into paragraphs: text at the root, blocks inside a paragraph, elements
    called `text` or `doc`, nesting past 64 levels. Text that somebody was still
    typing into a moved node is replayed in its new place.
  - Nodes of a newer version become paragraphs **only when the page is loaded**;
    with people connected they stay, and older tabs wait for a reload.
  - Removed without trace, because no editor ever shows them: maps, hooks and
    embeds, attribute values that are not plain.
  - Nesting past 256 levels is refused before it is applied (4400); a page that
    would pass 190,000 nodes takes no new ones (`page_full`).
  - A socket whose updates need more than 60 small or 10 moving repairs, or 3 s of
    work, in a minute is closed 4400.
- **`saved` means everything:** it is sent only when no accepted change is still
  unsaved. A page Go refuses (422) stays unsaved: `save_rejected`, stored again
  after the next change, kept when the last person leaves.
- **A refused load closes the socket** with its code (4401, 4404, 4410, 4503).
- **Internal calls** carry no replay protection (no nonce or timestamp). They run
  only on the internal `collab` network with a per-direction secret, and every
  operation only narrows access and is idempotent, so a replay can at most close
  connections again.

## Development

```sh
npm ci
npx vitest run     # tests
npx tsc --noEmit   # types (src and test)
npm run build      # dist/
```
