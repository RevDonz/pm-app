# 3c Task 14 — fix round 1 (CR Needs fixes; AppSec APPROVE + 1 Medium ruled; controller rulings)
Worktree /home/probersama/doni/pm-app-wt/f3c-l, branch feat/fase-3c-webhooks @89da721. Paths under api/internal/.

## Important
1. (CR 1) Resume `now` must keep the reason of an unnotified `restore`/`pruned` gap when it extends it (db/queries/webhooks.sql:86); `skipped` only for a fresh or already-`skipped` gap. Test starting from an unnotified restore gap (and pruned).
2. (AppSec M1, ruling a) E-mail through the existing outbox on: webhook created, URL changed, taken over (take_over or URL change by another admin). Recipients: the caller and, when the owner changes, the previous owner if still active. Content: project name (only for recipients who can see the project), URL HOST only, who, when; never the full URL or the secret; header-injection safe. Wording in Indonesian, same tone as the API-token e-mail (T5). Tests incl. the previous owner who lost access to a private project.
3. (AppSec M1, ruling b) A password RESET (self-service reset, admin-triggered reset, CLI reset-password) pauses the user's active/failing webhooks in the same transaction: state 'paused', paused_reason 'owner_reset' (add to the 0029 CHECK), cursor kept, no event. A normal password change doesn't. Mind lock order (users row → webhooks rows; no project lock afterwards) and refresh the notifier after commit. Put it next to RevokeAllForUser's callers without changing that function's signature (X-7). Resume works like for other pauses. Tests for each reset path + not for a normal change.
4. (Ruling) A URL change resets the retry state (attempt 0, next_attempt_at NULL, failing_since NULL) ONLY in state `active`; `failing`/`paused` keep their fields until resume. Wake the worker after commit. Test.
5. (Ruling) `pending` counts at most 1,000 (LIMIT 1000; 1000 means "1000 or more", say so in the DTO comment) and is never computed under the project lock: create answers 0 without counting; PATCH/resume/rotate compute it after the commit, and a failure there must not lose the once-only secret or turn a committed change into a 500. Test for the cap.

## Minor
6. (AppSec L3) Creating a webhook: 10/min per user, checked BEFORE URL validation/DNS; refused URLs count too (also for PATCH). Test.
7. (AppSec L4) Description refuses Cf (except ZWJ), Zl, Zp and control characters like token names; share the helper.
8. (CR m1) DELETE/resume/rotate call `readable` before taking the project lock, as PATCH does.
9. (CR m2) Stale comment dto.go:40. (CR m3) Test PATCH state "active" from `failing`.
10. Report: merge notes (publisher union in main.go, page.* names → 3b constants, multi_test.go arrives with 3b).

Already in carry-notes for T16: in-flight resume vs lost leadership (compare version), gap_notified conditional on the same gap_to_seq, owner re-check, prev_secret cleanup.
Rules: common/implementer-common.md; RED first this time; make test-api only under the lock; commits with the trailer; append "Fix round 1" to task-14-report.md.
