# 3b Task 7 — fix round 1 (CR Approved + 1 Important cross-task; AppSec CHANGES REQUIRED; DB approve + 1 Important)
Worktree /home/probersama/doni/pm-app-wt/f3b-p, branch feat/fase-3-pages @cd4d105. Your four deviations are accepted (rulings.md). Paths under api/internal/.

## High / Important
1. (AppSec H1) One member can OOM the api: 8 parallel prepares of a crafted 2 MiB, 60-level doc = 1,061 MiB RSS against mem_limit 1 GiB (2 parallel: 320 MiB).
   a. Context-aware semaphore of 2 around `prepare` (a wait that runs out → 503 `busy`, retryable for collab). The wait holds no DB connection.
   b. Plain text (and the mention list for T8) come from ONE walk of the already decoded tree; no re-parse, no quadratic copying per level. A deep doc costs ~2.5 s CPU today; report the new number.
   c. Test: N parallel crafted stores never exceed 2 in prepare; a small normal doc queued behind two crafted ones still answers within collab's 10 s timeout (or 503s). Put peak-heap before/after in the report.
2. (CR Important 1, ruling) Archiving must not lose typing. `read` in CheckCollabPairs arises ONLY from project archive, yet ExtendCollabGrants then stores mode='read', so the flush that follows gets 403 and the text is lost. Fix in Go, not collab (a flush-first with a time limit still loses text when the project lock is busy):
   - `check` still ANSWERS `read` (collab closes the writers), but never downgrades a live `write` grant in the DB, and does not extend its expiry either (bounded by the original ≤ 12 h).
   - The collab-token upsert for the same (page, user, session) in an archived project likewise keeps a live `write` grant and its expiry.
   - `none` still deletes the grant exactly as now (logout, removal, deactivation, page delete).
   - Tests: write grant → archive → check answers read → store still saves; the same with a new read token issued in between; a grant that was read from the start can't store; a removed member still gets 403; unarchive → check gives write and extends again.
3. (DB Important 1, ruling) The project row is locked on every save, yet only ~1 in 12 emits an event. Lock ONLY the page when no event is due and no revision rule needs the project; if it turns out to be due after the page lock, roll back and retry ONCE, project → page. Never take the project lock after the page lock. Keep CAS, step order of refusals, and the delete/restore/purge races correct; explain in the report why the page lock alone is enough (archive, page delete, project delete, role change). Test: a store that isn't due succeeds while another tx holds the project lock; a due one waits / answers 503.
4. (AppSec M1, ruling) Shrink revisions: at most one per 5 min per page, and prune beyond 200 at insert — never evicting the only copy of recent real history because of toggling. Test 300 toggles.

## Minor
5. (AppSec L1) Unlocked cheap pre-check (grant, page state, base_rev, sha) before `prepare`; keep the locked one as authority.
6. (AppSec L2) 10 s total context for Store (slightly under collab's client timeout), including the pool wait.
7. (DB) `last_content_event_at` column on pages (0027 is unmerged: edit it, keep up/down + live-data tests), written in the same UPDATE; drop the project_events scan.
8. (DB, ruling) No table split. `ALTER TABLE pages ALTER COLUMN ydoc_state SET STORAGE EXTERNAL`; autovacuum_vacuum_scale_factor 0.02 on pages and toast.*.
9. (DB) Don't rewrite `content`/`content_text` when identical (e.g. after undo) if that is a simple change; else LEAVE with the reason.
10. (CR 1) A doc that passes 2 MiB only after normalising → 413 like the rest, via a distinct size error from NormalizePageDoc.
11. (CR 3) Debug log line when the request context is done (no content, ids only).
LEAVE by ruling: AppSec L3 (no time limit on G24); CR 2 per-project cap (item 3 mostly removes it; note for T18).

Rules: common/implementer-common.md; make test-api only under the lock; small commits with the trailer; append "Fix round 1" (per item FIXED/LEAVE) to task-7-report.md.
