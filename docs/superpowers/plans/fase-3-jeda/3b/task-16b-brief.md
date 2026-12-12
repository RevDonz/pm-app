# 3b Task 16b — collab: check access on every connect (AppSec, from the T9 review)
Worktree /home/probersama/doni/pm-app-wt/f3b-y, branch feat/fase-3-collab @8e057af. Files: collab/src/server.ts (around :347 and :783), recheck/api client, collab/test.
1. Every connect calls the Go `check` for its (page, user, session):
   - right after verifyToken and the identity check, BEFORE the per-user, document and memory limits are taken; those limits must hold with parallel connects during the await (reserve or re-check after it);
   - repeated if a revocation for that user/session/project was noted while it ran;
   - `none`, or `read` for a write token → close 4403;
   - api unreachable or timeout (2 s, below the 5 s pre-auth limit): refuse when a revocation was noted since the token was issued, else accept as today (a short api restart must not lock editors out). Log without ids/tokens.
2. A connection that is still loading when a Go-triggered re-check runs is checked again when it attaches, if a revocation was noted since authentication.
3. A read answer for a token issued before a project was archived: the client must be able to reconnect with a new read token (4403 → new token), not loop.
4. Coalesce: many tabs reconnecting after an api restart must not flood Go (its check slots: 4 in flight) — batch or bound the calls, and never exceed the pre-auth limit because of queueing.
Tests (vitest, real server + fake api as in the existing suite): revoked user with a saved token and NO push can't open an already loaded document, neither read nor write; parallel connects respect the per-user limit during a slow check; check slow/down; archive → read; revocation during the check; revocation during load; 50 reconnects at once.
