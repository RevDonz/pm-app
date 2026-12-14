# SDD ledger — plan: docs/superpowers/plans/2026-12-12-fase-3b.md
Spec: docs/superpowers/specs/2026-12-12-fase-3-design.md (16b02ed). Branch feat/fase-3 @daf8593 (Fase 2 closed merged in). Common rules: ../common/implementer-common.md; pre-flight: ../fase-3-preflight.md.
Dispatched start-now lanes (see ../lanes.md); BASE for every first task = daf8593.
T1: implementer DONE_WITH_CONCERNS 5e0d9eb (make test-api ok; sqlc regen deferred to T2 — notify ItemID pointer). Reviews: CR + Database Optimizer.
T1 CR: Approved (0/0/5 Minor: cascade tests, parent_id/user_id/project_id FK indexes, CHECK lock note, left() chars vs bytes comment). Minors → folded into T2's dispatch if DB review agrees. After the 3a merge: rerun TestPagesMigrationOnLiveData + TestMigrateUpDownUp (X-1).
T1 DB review: Needs changes (pages_parent_idx; lock_timeout). Fix round 1 → a9dd2adabaf11e8ba (+ revisions created_at index, cascade tests, comment). Accepted: collab_grants.user_id, page_revisions.project_id, users FKs unindexed.
T14 (lane Y): implementer DONE_WITH_CONCERNS af351a1 (vitest 14/14, tsc). Reviews: CR + AppSec.
T14 CR: Approved (Minors: exp ceiling 5 s replay gap → cap exp ≤ now+60 or keep jti until exp+tol; explicit PUBLIC_BIND; assert ip in log; unused prosemirror deps until T15; npm ci --omit=dev in T18 Dockerfile). Waiting for AppSec.
T14 AppSec: APPROVE (Medium: WS bind derived from INTERNAL_BIND; pre-auth limits default). Hardening round 1 → ab2e50c294f7f9bb0 (explicit BIND, jti gap, pre-auth limits, doc-name log-injection guard, ip assert, notes).
T14 hardening: DONE 60893de (vitest 20/20). Re-review AppSec acfe131c8641b65b0. Notes for T18: compose BIND=0.0.0.0 + NODE_ENV=production; web provider sessionAwareness off.
T14 hardening re-review: APPROVE. Task 14: complete (commits daf8593..60893de, review clean). T18 note: collab ipv4_address on collab_edge + BIND to that address (not wildcard).
T15 dispatched to ab2e50c294f7f9bb0 (lane Y, BASE 60893de).
T1 fix round 1: 124ceef (pages_parent_idx, page_revisions_created_idx, cascade/self-parent/populated-down tests; make test-api ok). lock_timeout NOT applied → controller ruling in fase-3-preflight.md (dirty-DB risk). Re-review: DB ae3af87fa05f8796d.
T1 DB re-review: Approved (lock_timeout ruling sound; README must add a pg_stat_activity pre-check + no lock holders on notifications during migrate). Task 1: complete (commits daf8593..124ceef, review clean).
T2 dispatched to a9dd2adabaf11e8ba (lane P, BASE 124ceef).
T15 (lane Y): implementer DONE_WITH_CONCERNS 95d4f16 (vitest 46/46 ×5; G68 snapshot-containment fuzz). Reviews: CR + Backend Architect.
T2 (lane P): implementer DONE 54aca87 (make test-api 36 ok; mail LEFT JOIN items+pages, fails closed). Reviews: CR + AppSec. T8 note: email template page Subject/wording.
T2 CR: Approved. Carry: T8/T20 — web inbox must handle target:'page' (grouping/link) before page notifications are produced; T8 subject from the capped title; handler switch default case optional. Waiting for AppSec.
T2 AppSec: APPROVE (Lows: blank Subject fallback; handler switch default:continue+log; T8 notes). Task 2: complete (commits 124ceef..54aca87, review clean). Lows folded into T3 as a first small commit.
T3 dispatched to a9dd2adabaf11e8ba (lane P, BASE 54aca87; first a small commit for T2 Lows).
T15 Backend: approve with fixes (Imp: 403 no_grant drops unsaved text → keep pending, retry, give up after ~15 min; T16 recheck flushes before check; T18 depends_on api). Minors 3,4,6 collab-side; 5,7,8,9 Go-side → carry-notes. Waiting for CR.
T15 CR: Needs fixes (retained doc captured after await → api-recovery race). Rulings: store 403 no_grant → keep pending/retained, retry, give up after ~15 min (log.error); store 404 → gone. Fix round 1 → ab2e50c294f7f9bb0.
T15 fix round 1: 29a211c (retained captured before load; no_grant kept 15 tries; 404 gone; flush-capped backoff; fuzz lost-response; tripwire; entry split). Re-review CR a13f988372b59a126.
T15 re-review: Approved. Task 15: complete (commits 60893de..29a211c, review clean). Minor → T16: afterUnloadDocument never drops a dirty saver (fallback to the saver's own doc).
T16 dispatched to ab2e50c294f7f9bb0 (lane Y, BASE 29a211c).
T3 (lane P): implementer DONE_WITH_CONCERNS a1e5eda (T2 lows) + 52abb68 (page REST, events, protocol 4; make test-api 37 ok). Carry to T4: restore moves trashed sub-pages to top level; trash query in the lean test. Reviews CR + AppSec.
T3 AppSec: PASS (Lows: NormalizeTitle also maps Cf/Zl/Zp (keep ZWJ); no per-user mutation rate limit (repo-wide pattern → final review); archived vs deleted ordering ignorable). Waiting for CR.
T3 CR: Approved (Minors folded into T4's first commit). Task 3: complete (commits 54aca87..52abb68, review clean).
T4 dispatched to a9dd2adabaf11e8ba (lane P, BASE 52abb68; T3 polish commit first).
T16 (lane Y): implementer DONE_WITH_CONCERNS bc7e843 (vitest 75/75 ×3; 22 mutations caught). Ruling: accept the heap gate (new connections 4503 when heapUsed > 320 MiB) — measured Y.Doc heap 1.2×–13× encoded state means 300 × 2 MiB can't fit mem_limit 512m — cost if wrong: some connections refused under memory pressure (they retry). Ruling: bounded saver.flush (20 s) accepted. Reviews CR + AppSec.
T16 AppSec: approve with fixes (M1 closing sockets keep writing → closing flag + terminate after ~1 s; M2 tokens minted before a revocation → per project/session revocation timestamps 65 s, check before admit; M3 size-gate CPU → measure ≤ 1/s/doc; M4 global pre-auth cap ~100 + IPv6 /64). Ruling L1: Go-triggered recheck (grant already deleted) → check + close first, then flush (store → no_grant → retained); periodic 60 s recheck keeps flush-before-check (archive downgrade must not lose text). L2 per-user doc cap ~20; L3 reject INTERNAL_BIND == BIND outside loopback; L4 doc note; L5 accepted. Waiting for CR.
T16 CR: Needs fixes (C1: 2 MiB gate stops saving accepted text; I1 heap gate never fires — heap_size_limit 259 MiB at 512m; I2 closing sockets keep writing + DoS on the 500 cap; I3 decodable updates can partially apply). Ruling I3: accept residual risk (writers can change the doc anyway) + test. Fix round 1 → ab2e50c294f7f9bb0 (CR + AppSec M1–M4, L1–L3). T18 carry: --max-old-space-size explicit.
T4 (lane P): implementer DONE 52038b9 (T3 polish) + aae8e6e (delete/restore/trash/revisions/housekeeping; make test-api 37 ok). Reviews CR + AppSec.
T4 AppSec: APPROVE after Medium fix (purge races a restore: outer DELETE lacks deleted_at re-check → add it + FOR UPDATE SKIP LOCKED + race test). Lows: restore refuses pages deleted > 30 d (404); T9 must refuse grants/load/store for deleted pages + evict after page.deleted (carry); revision reads = can view project (matches spec). Waiting for CR.
T4 CR: Needs fixes (same purge/restore race; purged-parent restore placement; collision test). Ruling: titles keep ZWJ, ZWNJ, LRM, RLM; drop other Cf. Fix round 1 → a9dd2adabaf11e8ba.
T4 fix round 1: c6f8963. Ruling: purged-parent restore answered by invariant + test (a trashed sub-page can't outlive its parent: deleting a parent trashes its children in the same batch; purge oldest-first with the same 30-day cutoff restore enforces) — no extra column — cost if wrong: one mis-placed restored page. Re-review CR a1f2fdc0fc5a126a3 + AppSec aa7a1528405523a20.
T4 AppSec re-review: APPROVE. Waiting for CR re-review.
T4 CR re-review: all ADDRESSED; invariant holds. Task 4: complete (commits 52abb68..c6f8963, review clean).
T5 dispatched to a9dd2adabaf11e8ba (lane P, BASE c6f8963).
T16 fix round 1: de76a3e (gate keeps saving; heap gate 0.7× heap limit; closing sockets ignored + terminate 1 s; pre-revocation tokens checked; size measure ≤ 1/s; pre-auth 100 + /64; recheck order per ruling; own apply under try/catch; minors). Ruling: T18 uses --max-old-space-size=256. Re-reviews CR ab57173eef6c56420 + AppSec a958d681b9d53eb37.
T16 AppSec re-review: APPROVE. Lows N1 (per-IP pre-auth cap ~5), N2 (revocation slack = EXP_TOLERANCE_MS) → small follow-up commit; N3 → T19/T21 web: page_full ⇒ resync.
T16 CR re-review: approved pending N1. Ruling N1: Go-triggered recheck keeps check+close first (Go deletes grants before recheck; revoked writer's unsaved edits retained ≤ 15 min, saved if another writer opens the page). Last small commit → ab2e50c294f7f9bb0 (page_busy signal, per-IP pre-auth 5, slack = tolerance, comment, loading-window guard).
T16 round 2: 8e057af (page_busy; per-IP pre-auth 5; slack 5 s; queued updates during load ≤ 8 msgs/64 KiB). Re-review AppSec a958d681b9d53eb37 (scoped). Note for E2E: per-IP pre-auth cap 5 from 127.0.0.1 — watch 4429.
T16 round 2 re-review: APPROVE. Task 16: complete (commits 29a211c..8e057af, review clean). Lane Y (T14–T16) DONE @8e057af — merges into lane P before the single 3b merge (X-1).
T5 (lane P): implementer DONE_WITH_CONCERNS cdbee78 (normaliser; 2.46M-input fuzz with an independent allowlist checker + idempotence; 37 ok). Carry T7: normalise → PlainTextWith → TruncateUTF8 in store. Reviews CR + AppSec.
T5 CR: Needs fixes. Ruling Imp1: ratify 'text under leaf nodes (horizontalRule, hardBreak, mention) is dropped' — the editor never produces it and the strict renderer wouldn't show it — record it in rulings.md and keep the test exclusion with that rationale. Imp2: fix json.Marshal HTML escaping inflation (Encoder SetEscapeHTML(false)) + test. Minor1 ruling: href limit counted in characters (runes) per the brief. Waiting for AppSec, then one fix round.
T5 AppSec: PASS (M1 = CR Imp2; L1 quote/angle chars in href; L2 empty hostname; L3 for T7; renderer T21 is the primary gate for live editing). Fix round 1 → a9dd2adabaf11e8ba.
T5 fix round 1: de23992 (no HTML escaping; runes; quote/bracket/host rules; inline spaces; nil labeller; seeds; node cap 200k; fuzz 3.39M). Re-reviews CR a86da23a31f148b60 + AppSec aff9c043a51c4691a.
T5 CR re-review: all ADDRESSED. Waiting for AppSec re-review.
T5 AppSec re-review: LULUS. Task 5: complete (commits c6f8963..de23992, review clean).
T6 dispatched to a9dd2adabaf11e8ba (lane P, BASE de23992).
T6 (lane P): implementer DONE 7cecd95 (37 ok; golden vector accepted by collab's verifyToken; shapes match collab/src/api.ts). Accepted race: check can delete a just-re-issued grant (self-heals ≤ 60 s). Reviews CR + AppSec.
T6 AppSec: approve with fixes (M1 grant for a revoked session → SELECT session FOR KEY SHARE in the issuing tx; M2 load's has_grant must re-check live session + active user + pm_can_view_project). Lows L1 wildcard via ::ffff / require private IP literal; L2 timeouts + in-flight cap + per-route body limits + ≤ 500 checks; L3 log 404/410 probes + don't fetch ydoc_state before refusing; L4 uuid.Nil test. Waiting for CR.
T6 CR: Approved (Minors). Fix round 1 → a9dd2adabaf11e8ba (AppSec M1/M2 + L1–L4 + CR 1–7; CR's carry: T7 store missing → collab maps 404 gone — never run collab against a T6-only api).
T6 fix round 1: 9c1cfce (session lock at issue; load re-checks session/user/visibility; ordered grant locks; private-IP bind; limits + 16 in-flight). Re-reviews AppSec a1763b19fe5c67b75 + CR a36907c0f021a36fb.
T6 CR re-review: Approved. Waiting for AppSec.
T6 AppSec re-review: APPROVE. Task 6: complete (commits de23992..9c1cfce, review clean).
T7 dispatched to a fresh Backend Architect (the T1–T6 agent is at ~640k context) in wt/f3b-p, BASE 9c1cfce.
T7 (lane P): implementer DONE_WITH_CONCERNS cd4d105 (37 ok; -race ok; 15/16 mutants). Four deviations ruled (rulings.md). Reviews CR a36907c0f021a36fb, AppSec a1763b19fe5c67b75, DB af1f15a8de6dfe25f.
T7 DB: approve with one Important change. Take: #1 page-only lock when no event is due; last_content_event_at column instead of scanning project_events; shrink-revision min interval 60 s; skip content rewrite when identical; STORAGE EXTERNAL + autovacuum. LEAVE: table split (ruling); PruneExcessPageRevisions rewrite (later, if the table grows). Waiting for CR + AppSec.
T7 AppSec: CHANGES REQUIRED (H1 OOM: 8 parallel crafted prepares = 1,061 MiB RSS vs mem_limit 1 GiB → semaphore 2 + one-walk text; M1 shrink revisions unbounded; L1 cheap pre-check before prepare; L2 10 s total deadline). L3 LEAVE by ruling. Waiting for CR, then one merged fix list.
T7 CR: Approved + 1 Important (archive recheck loses the last typing; fixed in Go by ruling). Fix round 1 task-7-fix1.md → a900e537f051d4ee1.
T7 fix round 1: DONE_WITH_CONCERNS f06be2b, 498f85d, 75c4e36 (37 ok on 498f85d; RSS 1,128–1,182 → 400–459 MiB; parse CPU 1.3–1.46 → 0.18–0.24 s). Accepted: 150 hourly + 50 shrink revisions; Store deadline 7.5 s (slot wait ≤ 2 s comes first, collab gives up at 10 s). Re-reviews CR a36907c0f021a36fb, AppSec a1763b19fe5c67b75, DB af1f15a8de6dfe25f.
T7 re-review DB: approve. Closing: remove unused LastPageContentEventAt. LEAVE: EXTERNAL stays (lz4 unmeasured; CPU saved on every save, pages are small), wasted first pass, search_vec recompute. Waiting for CR + AppSec.
T7 re-review AppSec: APPROVE (no open Critical/High/Medium; residual Low: 8 due pages behind a long project lock delay other projects' saves, retried). Waiting for CR.
T7 re-review CR: Approved.
Task 7: complete (commits 9c1cfce..75c4e36, review clean). Dead query removal goes in T8's first commit. T8 → a900e537f051d4ee1 (base 75c4e36).
T8 (lane P): implementer DONE_WITH_CONCERNS 616e834 (37 ok; RED shown; 14/14 mutants). Three choices ruled/confirmed. Reviews CR a36907c0f021a36fb + AppSec a1763b19fe5c67b75.
T8 AppSec: APPROVE (L1 charge every validated editor, advisory locks in id order; L2 excerpt through plainLine in the mail). Waiting for CR.
T8 CR: Approved. Closing commit (self-exclusion only for a sole editor; limit charged to every validated editor; excerpt plainLine; merge/lost-response tests; exact 10-min edge) + T9 → fresh Backend Architect (a900e537f051d4ee1 at ~470k context).
T19 dispatched in lane 3b W (Realtime Collaboration Engineer, base cdc22d2).
T8 closing faf0109 + T9 9a6ef45: DONE_WITH_CONCERNS (38 ok; notifier checked against lane Y's internal.ts). 0027 gained notifications.editor_ids. Reviews: fresh Code Reviewer (both) + AppSec a1763b19fe5c67b75 (both).
T9 AppSec: APPROVE; M1 (lost push → ≤ 125 s) goes to collab as T16b (lane Y, fresh Realtime Collaboration Engineer). T8 closing: L1, L2 ADDRESSED. Waiting for CR.
T9 + T8 closing CR: Approved (6 Minors → first commit of T10).
Task 8: complete (commits 75c4e36..faf0109, review clean)
Task 9: complete (commits faf0109..9a6ef45, review clean; collab side = T16b)
T10 → a92e9ffb0b64c3cbc (base 9a6ef45).
T16b (lane Y): implementer DONE_WITH_CONCERNS 28ddb20 (vitest 100/100 x3). Reviews CR ab57173eef6c56420 + AppSec a958d681b9d53eb37.
T16b AppSec: approve with fixes (M1 fail-open only on network/timeout/502/503/504, else 4503; L1 re-check unverified connections every ~5 s; L2 waiting + admitted sockets ≤ 10 per user). All taken. Waiting for CR.
T16b CR: Approved (Minors). Fix round 1 → af7a34204a57c4e7b.
T19 (lane 3b W): implementer DONE_WITH_CONCERNS a404087 (vitest 1707, test-api ok, full e2e 194/0). Review CR ae1c8787aa8a5aa45. T20 starts in parallel → fresh Frontend Developer (base a404087).
T19 CR: Approved (Minors: snapshot tombstones, sub-page flash). Closing commit → af5b67ec0886b03ae (ProjectSync.ts only, same worktree as T20).
T19 closing 05459b3: also fixes the same bug for ITEMS (present in Fase 2 production: an own new task can vanish until reload after a reconnect race). Re-review CR ae1c8787aa8a5aa45.
Task 19: complete (commits cdc22d2..05459b3, review clean; E2E to be re-run with T20)
T9 follow-up 7a6ab4e + T10 2312379: DONE_WITH_CONCERNS (38 ok; search p95 45.8 → 64.7 ms at 10k pages, budget 100). Fase 2 search has the same ts_headline flaw (in production): fix by ruling in T10's fix round. Reviews CR ae1c8787aa8a5aa45, DB af1f15a8de6dfe25f, AppSec a1763b19fe5c67b75.
T10 AppSec: APPROVE; M1 (pre-existing, items/comments ts_headline) → distinct-words query + at most 2 searches in flight per user. Waiting for CR + DB.
T10 DB: approve. Take: exact ts_headline SQL for items/comments, cap anyWord at 8 words, pages query in a savepoint with a 1 s timeout → pages [] + log instead of a 503 for everything. LEAVE: database-wide jit=off. Waiting for CR.
T10 CR: Approved (T9 follow-up Approved). Fix round 1 task-10-fix1.md + T11 → a92e9ffb0b64c3cbc; T12+ fresh agent.
T16b fix round 1: DONE 87283b6 (vitest 107/107 x3). Re-reviews AppSec a958d681b9d53eb37 (+ question: bad answers keep unverified connections open) + CR ab57173eef6c56420.
T16b re-review AppSec: approve + decision (close unverified after 30 s of bad answers). Closing commit after CR.
T16b re-review CR: Approved. Closing commit (30 s rule) → af7a34204a57c4e7b.
T16b closing 7f09337 (vitest 108/108 x2). Re-review AppSec a958d681b9d53eb37.
Task 16b: complete (commits 8e057af..7f09337, review clean). Lane Y DONE @7f09337, merges into P before T17.
Lane P: merged feat/fase-3 and lane Y → base for T12/T13 ff90f2c. T10 fix 70c1cc0+83b4f82, T11 d2631ed: DONE (38 ok). Reviews: fresh CR + AppSec a1763b19fe5c67b75. T12+T13 → fresh Backend Architect.
T10 fix + T11 AppSec: APPROVE (M1 addressed; L1 CPU residual accepted). Waiting for CR.
T10 fix + T11 CR: Approved (Minors → small commit by the T12 agent).
Task 10: complete (commits 7a6ab4e..83b4f82 minus d2631ed, review clean)
Task 11: complete (commit d2631ed, review clean)
T20 (lane 3b W): implementer DONE_WITH_CONCERNS 51915ed (vitest 1758; E2E 28 + 10). Reviews CR a3f30584f977a8c17 + UI ad43ed252896549db. T21 starts in parallel → fresh Frontend Developer.
T20 UI: APPROVED WITH FIXES (I1 tab row at 768/390; I2 OpenBy on the second line; M1 move dialog focus; M2 phone copy; M3 secondary button; M4 drawer subtitle). Waiting for CR.
T20 CR: Approved (Minors). Fix round 1 task-20-fix1.md → a434e143743dfa317.
T21 (lane 3b W): implementer DONE_WITH_CONCERNS 71f5034 (54 new tests). Reviews CR a3f30584f977a8c17, fresh AppSec, Realtime af7a34204a57c4e7b (question: content that doesn't fit the schema is deleted from the shared doc). Existing gap (Fase 2 live): TipTap click handler opens links without noopener → fix in T22.
T21 CR: Approved (Minors → task-21-fix1.md). Waiting for AppSec + Realtime.
T21 Realtime: approve with fixes; new Task 16c (collab repair, honest saved, close on load refusal) → af7a34204a57c4e7b. Task count 72.
T12 e5568a6, leftovers 79e0b91, T13 20425cf: DONE_WITH_CONCERNS (40 ok; all budgets met but snapshot growth, ruled). Reviews: fresh CR; AppSec abf02472934d463f1 (T12); DB af1f15a8de6dfe25f (T13). T17 next (DevOps Automator); /collab route in the dev Caddy still needs the user's answer.
T13 DB: approve; take last_hourly_revision_at + lz4 A/B. Waiting for CR (T12/T13).
T21 AppSec: XSS gate holds; H1 (one hostile update makes a page unusable for everyone), M1 (collab saver retries forever), L1–L3. Into task-16c-brief.md (addendum → af7a34204a57c4e7b) and task-21-fix1.md → a42ad9ae202ec77a7.
T12/T13/leftovers CR: Approved (Minors → task-13-fix1.md).
Task 12: complete (commits ff90f2c..e5568a6, review clean)
T13: fix round 1 → aad2551103e42a86f (last_hourly_revision_at, lz4 A/B, link rule, test Minors).
T21 fix round 1: DONE_WITH_CONCERNS a28c6d6 (vitest 1861). Re-reviews AppSec a0f48113368dd0920 + CR a3f30584f977a8c17. T22 waits for T16c + T20 fix.
T20 fix round 1: DONE 8567c6a + a5e4ae2 (1,000 pages: dev 3.2–3.6 → 2.0 s, prod 0.7–0.8 s). Re-reviews CR ae1c8787aa8a5aa45 + UI ad43ed252896549db.
T20 re-review UI: APPROVED. Waiting for CR.
T21 re-review CR: Approved (Minors: pageGuard comment, pageFits prunes first; cursor drift during a prune accepted). T16c must ship with T22. Waiting for AppSec.
T20 re-review CR: Approved (3 races → closing commit, a434e143743dfa317).
T21 re-review AppSec: approved for merge (residuals → T16c items 9–10, T22 local depth guard).
Task 21: complete (commits 51915ed..a28c6d6, review clean)
T22 (f3b-w, base 1ae7df9) and T23+T24 (f3b-x) dispatched in parallel to fresh Frontend Developers.
T20 closing CR: Approved. Task 20: complete (commits 05459b3..1ae7df9 without T21's, review clean)
Task 20: complete (commits 51915ed, 8567c6a, a5e4ae2, 1ae7df9, review clean)
T16c (lane Y): implementer DONE_WITH_CONCERNS 6dd6cef (vitest 182 x2; 6,000 random seeds). af7a34204a57c4e7b retired (~672k). Reviews: fresh Realtime Collaboration Engineer (repair.ts in depth), CR fresh, AppSec a0f48113368dd0920. Open ruling: unknown nodes stay live → page lockable by a hostile writer.
T17: implementer DONE_WITH_CONCERNS 41a67d4 (contract 8/8 direct; no mismatch). Still to do: run through Caddy once the user allows the route. Reviews CR a18199f7dd022794b + AppSec abf02472934d463f1. T18 → add73beff42b4c5be after.
T17 AppSec: approve (M1 dev/E2E api+web on all interfaces, pre-existing → task-17-fix1.md). Waiting for CR.
T17 CR: Needs fixes (two runs at once) → task-17-fix1.md, same agent after/with T18.
T13 fix round 1: DONE 4c7a417, e87b7b4, d194283 (40 ok; bench ok; EXTERNAL stays, lz4 saves only 15–22 %). Re-review CR a18199f7dd022794b.
T13 re-review CR: Approved.
Task 13: complete (commits e5568a6..d194283 without T17's, review clean). Api tasks T1–T13 DONE.
T16c AppSec: NOT approved. High 1 process crash (push(...pending) overflow), High 2 silent data loss (nesting in another root), High 3 event-loop freezes (settle/hash/before/replay), Medium 4 memory of moved ranges. Agrees: convert unknown nodes live; deploy collab before web. Waiting for the Realtime review (incl. a simpler design) before the fix list. Controller's idea to weigh: refuse hostile updates BEFORE applying (linear scan of decoded structs: roots, types, attribute values, depth, unknown names, pending structs) and repair only honest misfits.
T16c Realtime: do not merge as is; gate design recommended and prototyped. New Task 16d (replaces the repair) → a1ab4642b4e23130e as implementer; new Task 22b (empty XmlText in the web). Task count 74; T16c counts as done only with T16d.
T17 fix 9314d84, T18 e06896e: DONE(_WITH_CONCERNS; static only). Reviews CR a18199f7dd022794b (both) + fresh AppSec (T18). Deploy facts for the final report: upgrade needs $DC down (never -v) → up, ~1–2 min; three collab secrets in .env BEFORE checkout; rehearsal needs another host or a window.
T18 AppSec: fix M1, M2 before deploy (task-18-fix1.md). Waiting for CR.
T17 fix CR: Approved. Task 17: complete (commits 41a67d4 + 9314d84, review clean; the run through Caddy still waits for the route)
T18 CR: Needs fixes (README only). Fix round 1 → add73beff42b4c5be.
T18 fix round 1: DONE_WITH_CONCERNS f2b3d53. Re-reviews CR a18199f7dd022794b + AppSec a8fcce422100565b1.
T18 fix AppSec: APPROVED statically; N1 (--password-stdin for admin create/reset-password) + N2 (chmod 600 .env first) → closing commit. Waiting for CR.
T18 fix CR: Needs fixes (two README lines; no further review needed). Closing commit → add73beff42b4c5be.
USER APPROVED (2026-12-12): add /collab to the dev Caddyfile and restart pm-app-dev-caddy-1. Config validated; applied under the lock in the background. Afterwards: run collab-contract.spec without COLLAB_WS_URL.
T18 closing 606dfe1 (test-api ok). Task 18: complete (commits e06896e, f2b3d53, 606dfe1; static only; password-stdin code to be re-read in the whole-branch review; rehearsal open)
T22 (lane 3b W): implementer DONE_WITH_CONCERNS f99dc27..f214185 (vitest 1964; 8 tests vs lane Y's server). No screenshots/browser run yet → after the merge of P+W+X+Y (Caddy route needed). Reviews: fresh CR, Realtime (fresh), AppSec a0f48113368dd0920. ad13cae1384153d58 near the context limit.
T22 AppSec: not approved yet (M1: unsent text sent under another account) → task-22-fix1.md. Waiting for CR + Realtime.
