# 3c Task 16 — fix round 1 (CR Needs fixes; AppSec approve + 3 Low)
Worktree f3c-l @1a98df1; api/internal/webhooks/.
1. (CR 1, Important) A webhook with attempt > 0 counts as SLOW until it succeeds (schedule.go:49, worker.go:227; add the column to ListDueWebhooks), so receivers that die together can't keep taking the reserved slot on their retries. Test: four receivers with a fast history that time out + one healthy one, checked on the retry.
2. (AppSec L2) At most 2 running rounds per project, so one project's ~900 ms "fast" receivers can't hold every slot. Test.
3. (CR m1) The hold after a fault on our side ends when the webhook's version moves (resume, URL change): store the version with the hold, return it from ListDueWebhooks. Test.
4. (CR m2) Once the hold reaches 5 min, write a fixed text to last_error (no attempt counted, state unchanged), e.g. "Pengiriman tertunda karena gangguan di server." and clear it on the next success. Don't bump version for it in a way that breaks 3 or the leader check. Test.
5. (CR m3 = AppSec L3) worker.go:535 logs the seq VALUE, not the pointer.
6. (AppSec L1) Ping on a webhook whose owner is inactive or can't see the project → 409 webhook_owner_lost in the handler, nothing sent. Test.
7. (CR m4) TestLeaderFailover asserts a generous bound (LeaderRetry + one round + margin).
8. Report: correct Concern 1 (CR: it happens 2–4 times, not once).
