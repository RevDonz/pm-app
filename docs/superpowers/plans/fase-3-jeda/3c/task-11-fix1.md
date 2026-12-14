# 3c Task 11 — fix round 1 (CR + AppSec + Database Optimizer + controller rulings)
Worktree /home/probersama/doni/pm-app-wt/f3c-m, branch feat/fase-3c-import @fcf4386. Reports for context: task-7..11-report.md; reviews quoted below.

## Important
1. (CR) B3 invariant: an archived parent must not end up with an open child. Before inserting, find archived parents with a non-closed, unarchived child in the plans → leave the parent UNARCHIVED (keeps the hierarchy, matches auto-archive) with a warning. Regression test (Linear: parent Done+archived, open child, include_archived).
2. (CR + AppSec M1) Stalled upload holds the process-wide slot + 128 MiB: set a read deadline via http.ResponseController before reading the body (2 minutes), map the timeout to a clear 4xx, CLEAR the deadline before the transaction starts; re-check the admin role after the upload. Test with a body that stalls.
3. (DB #1 + #2, CR Minor 1, ruling) Speed: the realistic benchmark (5000 Done issues with 3 labels, 1 module, 1 assignee, 1 link + 20000 comments) took 56.8 s vs the 60 s limit. Cache GetStatus/StatusByCategory/open-status choice once per run; reserve item numbers with one `UPDATE projects SET item_seq = item_seq + $n RETURNING item_seq`; write rows in chunks (pgx.Batch or INSERT … SELECT unnest) for work_items, status history, assignees, labels, modules, followers (ON CONFLICT DO NOTHING), relations, activities, comments — parents before children. Keep the single transaction, the validators, the per-item invariants (versions, refs, dates) and the existing non-import insert path unchanged (extend opt-in helpers; don't fork the invariants). Target ≤ 10 s for the realistic shape on the shared host; report both shapes before/after. Make the realistic shape the committed benchmark.
4. (AppSec M2, ruling) mutation.Runner: `SET LOCAL lock_timeout = '10s'` for ordinary write transactions; 55P03 → 503 `project_busy` "Proyek sedang sibuk. Coba lagi sebentar." + Retry-After. Not for the import tx itself, not for jobs that must wait (check each caller), and NOT in migrations (separate ruling). Tests. (Lane 3b also edits mutation.go for RequireEntityWrite — touch only Runner.Run.)

## Medium/Low
5. (AppSec L1) Import rate limit: 5/min/user (429 like the preview's).
6. (AppSec L2) Clamp comment times to ≤ now.
7. (AppSec L3) Jira reporter through the same never-an-address helper Linear uses; Epic module names through CleanName.
8. (AppSec L4) Suppress module.created/cycle.created during import (the resync covers them); cap new labels per import (e.g. ≤ 500, keep the existing per-project limits if any).
9. (CR Minor 3) Import-run warnings listed before parser warnings (so wont_do_kept_done / archived_open_skipped / cycle_overlaps_project are never hidden by the 50 cap).
10. (CR Minor 4) Preview adds a note with the count of Won't-Fix-like issues that will go to the cancelled status.
11. (CR Minor 5) TestImportAllOrNothing proves rollback after the first write (Linear file creating modules then hitting too_many_cycles).
12. (CR Minor 6) Tests for: mapping > 1 MiB, missing csv/mapping parts, create_modules:false with an existing module, Intake parent/child detachment.
13. Ruling: imported closed items with an old ResolvedAt follow the project's auto-archive setting like native items; mention it in the import result when auto-archive is on.
14. Notes for T22 (web): never show "Impor {n} task" from preview `issues` alone (duplicates/archived included); show "Impor besar menahan perubahan di proyek ini hingga satu menit." — adjust the copy if the new duration is ≤ 10 s.

Rules: common/implementer-common.md; make test-api + the bench only under the lock; commit with the trailer; append "Fix round 1" to task-11-report.md.

15. (from 3a T7 review) Velocity/progress caches key on (cycle id, version): the import writes BACKDATED scope history into cycles (possibly ended ones), so it must bump `version` of every cycle it attaches items to (cycles it creates are new anyway) — else cached velocity/burndown of an ended cycle goes stale. Test: cached velocity of an ended cycle changes after an import into it.
