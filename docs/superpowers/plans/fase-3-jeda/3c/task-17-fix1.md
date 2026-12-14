# 3c Task 17 — fix round 1 (DB approve; AppSec approve + 3 Low; CR below when in)
Worktree f3c-l @f2f1f93.
1. (AppSec L2) after-restore: the seq bump and the webhook pause in ONE transaction, so a failure never leaves webhooks active with a moved seq. Test a failure in the pause → nothing changed.
2. (AppSec L3) A dump older than 0028/0029 (after-restore runs BEFORE migrations per the README): missing webhooks/api_tokens tables are skipped with a clear line, exit 0; any other error still fails. Test on a database migrated to 0023 and to 0027/0028.
3. (AppSec L1) The command's output tells the operator, per paused webhook: check URL and owner, rotate the secret with "segera" before resuming (an immediate rotation after the backup is undone by the restore). README text → T26 carry.
## From the Code Reviewer (Approved; Minors)
4. (m1) TestHousekeepBesideTheWorker doesn't catch a missing version bump (the worker is re-elected on the same connection): assert that no step-down happened (captured log, or a long LeaderRetry so a step-down times out).
5. (m2 = item 1) If one transaction isn't possible, the error must say "do not start the api; run this again". Fix the comment at worker.go:364 or check holes inside the page too.
6. (m3, m5) gap.go:68-75 order vs comment; jobs/prune.go:88 wrap.
7. (m4) stopWithoutOwner, detectGaps and trimDeliveries collect errors per webhook instead of stopping at the first.
