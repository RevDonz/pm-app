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
- **The gate** (`src/gate.ts`) looks at every update before it is applied. Yjs
  never moves or renames a node, so what may stand where is settled when a node
  is made, and simultaneous edits cannot break it: an update with a node, mark,
  value or place that no editor of ours makes, in another root than `default`, or
  with text below level 64 is refused as a whole and its sender closed. So is
  one that Yjs would keep waiting or could apply only half: a struct that refers
  to a later change, a circle between two clients' changes, a known change whose
  new end stands somewhere else. Should one pass all the same, collab sees that
  something is left waiting and throws the page away (see Time).
  - 4406 `schema`: a node or mark this version does not know, which a tab of a
    newer version sends after a rollback. Connecting again cannot help.
  - 4400 `refused`: everything else (`malformed`: it does not decode).
  - A change that builds on one we have not got (typing right after a reconnect;
    after an update refused with `page_busy`) waits: at most 64 messages, 256 KiB
    and 10 s per socket, then 4409 `resync`: the client connects again and sends
    everything it has.
- **The repair** (`src/repair.ts`) only inserts: simultaneous edits can leave a
  page, list, quote or item without what it must hold, and then it gets an empty
  paragraph (or item) in the same message. When a page is loaded, nodes of a newer
  version become paragraphs with their text. That alone is not stored: the same
  state gives the same result again, and the next edit stores it. Change `RULES`
  in `repair.ts` with any of its rules.
- **Time.** One update may take 4 s (then it is stopped in the middle, the page is
  thrown away and loaded from Go again, and everybody on it connects again: 4503;
  what was accepted and not stored yet is kept when the update that did it was
  more than a few keys, and else is in the tabs, which send it again) and one person's updates 10 s per minute
  on all sockets together (then 4429 `work` until some of it has run off). Reading a
  stored page may take 5 s (else 4503).
- Codes and reasons of these closes: `CLOSE_UPDATE` in `src/limits.ts`.
- **`saved` means everything:** it is sent only when no accepted change is still
  unsaved, to everybody after a store and to a client right after it has connected
  and sent what it had. A page Go refuses (422) stays unsaved: `save_rejected`, stored again
  after the next change, kept when the last person leaves (for an hour, then given
  up with an error in the log).
- **A refused load closes the socket** with its code (4401, 4404, 4410, 4503).
- **Internal calls** carry no replay protection (no nonce or timestamp). They run
  only on the internal `collab` network with a per-direction secret, and every
  operation only narrows access and is idempotent, so a replay can at most close
  connections again.

## Development

```sh
npm ci
npx vitest run     # tests
EDITOR_FROM=1000 EDITOR_SEEDS=500 npx vitest run test/editors.test.ts   # more runs with real editors
npx tsc --noEmit   # types (src and test)
npm run build      # dist/
```
