# SDD ledger — plan: docs/superpowers/plans/2026-12-12-fase-3a.md
Spec: docs/superpowers/specs/2026-12-12-fase-3-design.md (16b02ed). Branch feat/fase-3 @daf8593 (Fase 2 closed merged in). Common rules: ../common/implementer-common.md; pre-flight: ../fase-3-preflight.md.
Dispatched start-now lanes (see ../lanes.md); BASE for every first task = daf8593.
T2 (lane S): implementer DONE_WITH_CONCERNS 6264a14 (make test-api 28 pkgs ok; 17.7 s seed). Review: CR.
T2 CR: Needs fixes (fase3 preset must refuse db 'pm'; Board+Overview test; relation direction check). Fix round 1 → a132b613e31021230.
T1 (lane B): implementer DONE f584bd6 (make test-api 36 ok; 0024/0025 up-down-up on a throwaway DB). Review: CR.
T1 CR: Approved (Minors → T5 brief: README 1.1-rollback clause '(selama database belum di 0024)'). Task 1: complete (commits daf8593..f584bd6, review clean). Lane B next: T5 after lane S (T2) merges (plan order: S first, then B ckpt1).
T2 fix round 1: f8d2c16 (CheckSeedTargetFase3 refuses pm; combo test; relation direction pinned; minors). Re-review CR a07d61cc087284ff2.
T2 re-review: Approved. Task 2: complete (commits daf8593..f8d2c16, review clean).
Merge: lane S (f8d2c16) and lane B checkpoint 1 (f584bd6) → feat/fase-3 ea2195d (clean; go build + vet ok; make test-api running under the lock).
Lane B next: T5 (merge feat/fase-3 ea2195d into feat/fase-3a-api first).
T5 dispatched: Database Optimizer a9aac495c58e7dae7 in wt/f3a-b (merges feat/fase-3 ea2195d first).
feat/fase-3 @ea2195d: make test-api under the lock exit 0, 36 packages ok, 0 FAIL.
T3 (lane W): implementer DONE_WITH_CONCERNS 2630668 (vitest 1645; csp.spec 4/4 dev + prod build; full e2e 190/0). Concerns: one header with two policies on /r/*; prefetch skips proxy; all routes dynamic (perf-board not run). Reviews: CR + AppSec.
T3 CR: Approved (Minors: purpose matcher → AppSec; Host regex warn; README Host/X-Forwarded-Proto line at 3a closeout; console hydration check on prod run; perf-board at the RC gate). Waiting for AppSec.
T3 AppSec: APPROVE (Low-1 drop purpose matcher; Low-2 no-store assertion + README CDN/Host note; Low-3 anchor matcher; Low-4 trusted types later). Fix round after the prod deploy.
T5 (lane B): implementer DONE_WITH_CONCERNS 5bcbd9c (make test-api 37 ok; bench p95 199 ms warm / 232 ms cold vs 800 ms budget on 20k items). Ruling: 0026 is comments-only — the candidate index is never chosen by the planner and doesn't lower p95 (+3.7 %); spec §5.0.2 favours no unused indexes — cost if wrong: one index line later. Reviews CR + AppSec.
T5 AppSec: PASS. Medium → fix: a small global concurrency cap for analytics queries (semaphore ~4, else 503). Lows: limiter keyed on principal user (3c T12 note), ORDER BY clarity, T12 test for narrow-scope token on overview. Waiting for CR.
T3 fix round 1: c7988b8 (anchored matcher; no Purpose skip; no-store assertion; Host warning; prod console clean). Re-review AppSec ad3c0c80953a5e0cb.
T3 AppSec re-review: APPROVE (prod console check was run with E2E_PROD_BUILD=1 per the implementer). Task 3: complete (commits daf8593..c7988b8, review clean). Nit → T4 first commit: warnedHosts stores the truncated host.
T4 dispatched to ae6f9482f3facb755 (lane W; merges feat/fase-3 ea2195d first; BASE = the merge result).
T5 CR: Approved (Minors). Fix round 1 → a9aac495c58e7dae7: AppSec Medium (global concurrency cap) + CR minors 1,4,5,6 + bench wording; then lane B checkpoint 2 merges (0026).
T5 fix round 1: 0df3e26 (4-slot cap, 250 ms wait → 503; ruling comment; timeout clamp; client-gone debug; cancel case k). Re-review CR ab99aedc42b1b5d69.
T5 re-review: all ADDRESSED. Task 5: complete (commits ea2195d..0df3e26, review clean). Minor → T6 first commit: TestAnalyticsConcurrencyCap sets MaxConns on its pool (deadlock on ≤ 4-CPU hosts).
Merge: lane B checkpoint 2 → feat/fase-3 fast-forward to 0df3e26 (0024–0026 in; build+vet ok). X-1: 3b may merge next once complete.
T6 dispatched to ac3e938b1422f2a42 (lane B, BASE 0df3e26).
T4 (lane W): implementer DONE_WITH_CONCERNS 12be971 (+76d9dd7 nit, c9db9d9 merge of feat/fase-3 @ea2195d) (vitest 1660; targeted specs 66 passed). Reviews CR + UI Designer.
T4 UI: approve with fixes (Imp: text-on-fill contrast — light --cat-done/--chart-2 → #197a41; rule: text on a category fill uses --text on a tinted bg, never white; contrast test for the shipped pairing; level prop test). Decisions: EmptyState border-dashed border-border-strong (+ ArchiveScreen uses EmptyState); error card change accepted. Waiting for CR.
T4 CR: Approved (Minors: cn() radius conflict; EmptyState role; ΔE 11.3 thin; hatch geometry). Fix round 1 → ae6f9482f3facb755 (UI Important + decisions + CR minors + extra specs).
T6 (lane B): implementer DONE ee868ac (pool size fix) + 113703f (velocity; 37 ok). Review CR.
T6 CR: Approved. Task 6: complete (commits 0df3e26..113703f, review clean). Carry to T7: projects.Require before LoadVelocity; AnyPoints edge test; parity fixture (b,c,r1,r2,g,h,i,k).
T7 dispatched to ac3e938b1422f2a42 (lane B, BASE 113703f).
T4 fix round 1: ef0f5a3 (done green #197a41; tint rule + contrast test ≥ 10:1; EmptyState border-strong + role; Archive uses it; Skeleton radius by caller; 68 specs passed). Re-review UI a6f0db8fd8522a82c.
T4 UI re-review: APPROVED. Task 4: complete (commits c9db9d9..ef0f5a3, review clean).
T8 dispatched to ae6f9482f3facb755 (lane W; merges feat/fase-3 0df3e26 first).
T8 (lane W): implementer DONE_WITH_CONCERNS 357b5f8 + b0f6e87 (vitest 1678; 77 specs, shortcuts fixed). Ruling: the palette Esc race (Esc at palette open closes the panel) is a PRODUCT bug to fix in T8's fix round, not only in the test — more frequent since T8. Reviews CR + UI Designer.
T8 UI: APPROVED (ships now); I1 before T9: short count '0 dari 3' < 1280 + basis-40; ruling: layout words from 1440 (icon + tooltip below) so five layouts keep 2 toolbar rows at 1280; layouts.spec covers five layouts at 768/1024/1280. Minors M1 active ring, M2 phone menu label, M3 360 check in T9. Waiting for CR (incl. Esc race root cause).
T8 CR: Needs fixes (Esc race root cause proven: Radix layer handover one render late; exact fix). Ruling: layout words from 1440. Fix round 1 → ae6f9482f3facb755; T9 goes to a fresh Frontend Developer.
T7 (lane B): implementer DONE_WITH_CONCERNS 47a6019 (37 ok; warm p95 277/286 ms ≤ 300; cold 795/670 reported). Reviews CR ab99aedc42b1b5d69 + AppSec abbda9b4daed6cd9b + DB Optimizer (fresh).
T7 AppSec: PASS (Lows: 10 s context deadline for readTx; T12 principal). Waiting for CR + DB.
T7 CR: Approved (Minors: 90-day default-range bench — predecessors query unmeasured; child-loading duplication + skip 3 unused loads; Require 57014 → 503; comments; test leftovers). Waiting for DB review.
T7 DB: CHANGES REQUESTED (warm p95 348 ms with realistic assignee/label rows; trim items select; jit off; drop history join; bench 90 d). Ruling: slotWait 2 s. Ruling: the 300 ms budget is judged on the representative seed, not the old one. Fix round 1 task-7-fix1.md → ac3e938b1422f2a42.
T8 fix round 1: DONE_WITH_CONCERNS de329b9 + 01d1284 (vitest 1691, 87 specs). Re-reviews CR a4ee8e3bbaed5cb08, UI ad43ed252896549db. T9 next → fresh Frontend Developer.
T8 re-review UI: APPROVED (I1, M1, M2 addressed). Optional minor for T9: decorative ArrowUpDown in the sort select < 1280 (ListView.tsx:138), re-check 1024 with an active sort. Waiting for CR.
T8 re-review CR: Approved, all nine addressed.
Task 8: complete (commits f3fb6d6..01d1284, review clean). T9 → fresh Frontend Developer (base 01d1284); carries the optional UI minor and the `?`+Ctrl+K+Esc+Esc E2E.
T7 fix round 1: DONE_WITH_CONCERNS 67ad87a, f3c9904, 9de6c2a (37 ok; 12 m unfiltered 353 → 370/293/294; 90 d unfiltered 403 → 256/248/250; cold 725–763 → 319–464). Ruling: 12 m unfiltered gates at 400 (target 300). Re-reviews CR ab99aedc42b1b5d69 + DB a2f1c45ba3829cbed.
T7 re-review DB: APPROVED, stop optimising. Closing commit needs: bench gate 400 for 12 m unfiltered only + log the 300 target. Waiting for CR.
T7 re-review CR: Approved. Closing commit → ac3e938b1422f2a42 (400 ms gate for 12 m unfiltered, Compute full-vs-lean guard). Then controller merges lane B (checkpoint 3) into feat/fase-3.
Task 7: complete (commits 113703f..ded12d5, review clean; 12 m unfiltered 275 ms on the closing run). Lane B DONE; checkpoint 3 merged into feat/fase-3 @7c5fca3.
feat/fase-3 @7c5fca3 (lane B merged): make test-api exit 0, 37 packages ok.
T9 (lane W): implementer DONE_WITH_CONCERNS 30b7dcb + d0e3bd5 (vitest 1713; E2E 65/0). Never ship T9 without T10 (? overlay lists edit keys). Reviews CR a4ee8e3bbaed5cb08 + UI ad43ed252896549db.
T9 UI: APPROVED WITH FIXES — I1 no cue that more columns exist (frozen-edge shadow + right fade), M1 sortable header icon, M2 due year title, M3 phone filter icon size, M4 skeleton quick-add row; Kode 96 / Judul 192 at 768; plan copy approved. Waiting for CR.
T9 CR: Needs fixes (row memo broken by new Maps per publish; sticky cells scroll the table). Fix round 1 task-9-fix1.md + then T10 → a48d3fa2b016222d5 (re-review of the fixes goes with the T10 review).
feat/fase-3 @fcbbdcd: 3a web lane merged up to T8 (01d1284). Lane 3b W opened.
T9 fix b5bf0f4 + T10 945ea38: DONE_WITH_CONCERNS (vitest 1730; E2E 120/0). Reviews CR a4ee8e3bbaed5cb08 + UI ad43ed252896549db. T11 starts in parallel → fresh Frontend Developer.
T11 (lane K, f3a-k) and T13 (lane G, f3a-g) dispatched in parallel from 945ea38.
T9 fixes UI: addressed except dark fade. T10 UI: APPROVED WITH FIXES — I1 phone note mentions Esc (two copies), I2 dark fade, M1 fade over ring while editing, M2 check on saved value, M3 Estimasi width 208/256, M4 title editor 360 + semibold, M5 pencil cue, copy 'akan digabung'. Waiting for CR.
T10 CR: Needs fixes (untouched editor reverts a remote change; a waiting commit hits the wrong editor). Task 9: complete (commits 01d1284..b5bf0f4, review clean). Fix round 1 task-10-fix1.md → fresh Frontend Developer (a48d3fa2b016222d5 at ~560k).
Task 9: complete (commits 01d1284..b5bf0f4, review clean)
T10 fix round 1: DONE ad5c0ff (vitest 1739; E2E 25/0). Re-reviews CR a4ee8e3bbaed5cb08 + UI ad43ed252896549db. feat/fase-3 merged into lane W; T15 → a6ba74126d26362d7.
T10 re-review UI: APPROVED once M3 changed (Estimasi opens at cell width: text 96, wide false for the error). Waiting for CR.
T10 re-review CR: Approved (Minor: half-typed date in an empty cell). Closing commit with T15.
Task 10: complete (commits b5bf0f4..ad5c0ff, review clean; small closing commit checked with T15). Carry T16: the hidden pencil icons are 414 of 1,170 grid DOM nodes.
T10 closing 1a9893f; T15 (lane W): implementer DONE_WITH_CONCERNS 67a5c1e (vitest 1758; E2E 54/0). Reviews: fresh CR + fresh UI Designer. Carry (after K/G merge): FilterBar count '1017 dari 1017' → Indonesian thousands separator.
T15 UI: approve after Important fixes (task-15-fix1.md). Waiting for CR.
T10 closing 1a9893f CR: ADDRESSED.
T15 CR: Needs fixes (false "no tasks" after clearing a filter; tests don't tie numbers to the page). Fix round 1 (24 items) → fresh Frontend Developer (a6ba74126d26362d7 at ~523k).
T11 (lane K): implementer DONE_WITH_CONCERNS 812d9de (vitest 1756; E2E ok). Never ship T11 without T12 (tasks without a due date are invisible). Reviews CR a7512a1a70126c91c + UI a4892851e46d87c22. T12 → a60b5d46acdb42680 after.
T11 UI: approve after Important fixes (task-11-fix1.md). Waiting for CR.
T13 (lane G): implementer DONE_WITH_CONCERNS e3dfe03 (vitest 1763; E2E ok). Never ship T13 without T14. Reviews: fresh CR + UI a4892851e46d87c22.
T11 CR: Needs fixes (silent loss of a failed create; late scroll by Hari ini). Fix round 1 + T12 → a60b5d46acdb42680 (re-review of the fixes goes with T12).
T13 UI: approve after Important fixes (task-13-fix1.md). Waiting for CR.
T13 CR: Approved on condition (roving stop). Fix round 1 + T14 → adb5d1a456e03c667 (re-review of the fixes with T14).
T15 fix round 1: DONE_WITH_CONCERNS 9bb8db8 + b71f653 (vitest 1767; E2E 71+6). Re-reviews CR a7512a1a70126c91c + UI a4892851e46d87c22. Next for aecf53ee93850e594: merge lanes K + G, then T16.
T15 re-review UI: approve (closing list task-15-closing.md). Waiting for CR.
T15 re-review CR: Approved.
Task 15: complete (commits 67a5c1e..b71f653, review clean; closing copy commit → aecf53ee93850e594)
