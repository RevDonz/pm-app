# 3a Task 7 — fix round 1 (Database Optimizer: changes requested; CR approved; AppSec PASS)
Worktree /home/probersama/doni/pm-app-wt/f3a-b, branch feat/fase-3a-api @47a6019. DB probe output: /tmp/claude-1000/s/113535846256/scratchpad/dbopt-t7/probe.txt

## Important
1. (DB 1) The bench seed is unrepresentative: the heavy project has no assignees or labels. Seed realistic child rows (the reviewer used 7,286 assignee and 12,943 label rows on 10k items → warm p95 348 ms, over budget). Commit this seed and re-gate on it. Do this FIRST and record the "before" number.
2. (DB 2) ListAnalyticsItems: the cost is transfer + decode. Select only what Match and Compute use: id, number, type, title, status_id, priority, due_date, start_date, requester_email, created_at, archived_at, estimate_points, cycle_id. Same WHERE. Drop the confirmation, email, attachment and parent reads (= CR Minor 2, second half). Verify against filter.Match/Compute yourself that nothing in the filter spec needs a dropped field; a test must fail if a filter key starts needing one.
3. (DB 3) `SET LOCAL jit = off` in readTx (cold p50 591 → 367 ms; also helps the overview).
4. (DB 4) History: drop the work_items join and its three w. predicates from `hit` ONLY IF results stay identical (Compute ignores unknown items: prove it with the existing parity and thinning tests, including archived, intake and deleted items).
5. (DB minor + CR 1) Bench the DEFAULT 90-day range too (predecessors 60 ms there vs 4 ms at 12 months). Try the reviewer's fix: remove `s.at >= from_t` from the lateral, use `WHERE pred.to_category NOT IN ('done','cancelled') OR pred.at < from_t`, and delete ListAnalyticsPredecessors. Keep it only if TestAnalyticsHistoryThinningIsLossless and the parity tests still pass. Gate 90 days warm at the same 300 ms.

Budget: warm p95 ≤ 300 ms for both ranges, with and without a filter, on the representative seed. If it still misses after 2–5, do NOT raise the budget, trim the seed or weaken the gate: report the numbers and where the time goes; the controller rules.

## Minor
6. (DB) slotWait 250 ms is shorter than one request, so a fifth simultaneous viewer gets a 503. Ruling: slotWait = 2 s (the wait must not hold a pool connection). Test.
7. (AppSec) 10 s context deadline around the whole readTx incl. Go compute → the same 503.
8. (CR 3) A 57014 inside projects.Require surfaces as 503, not 500, and is logged — without changing the 404 behaviour.
9. (CR 2) One shared child-filling function instead of the duplicate in dto.go:336/:394, if item 2 leaves any duplication.
10. (CR 5, 6) Fix the comments (Makefile:37 "warm and cold" → warm only; handlers.go:5; compute_test.go:210) and the test leftovers (`_ = openBug`, unused `Want`).
Ruling already recorded: zero-count rows are omitted in by_assignee/by_status/by_label.

Merge notes to keep in the report: lane M edits cycles.sql/items.sql (union, then make sqlc); lane P changes canView to auth.User (views/service.go:277).
Rules: common/implementer-common.md; make test-api and the bench only under the lock; small commits with the trailer; append "Fix round 1" (per item FIXED/LEAVE + before/after table) to task-7-report.md.
