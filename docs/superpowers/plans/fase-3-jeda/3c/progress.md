# SDD ledger — plan: docs/superpowers/plans/2026-12-12-fase-3c.md
Spec: docs/superpowers/specs/2026-12-12-fase-3-design.md (16b02ed). Branch feat/fase-3 @daf8593 (Fase 2 closed merged in). Common rules: ../common/implementer-common.md; pre-flight: ../fase-3-preflight.md.
Dispatched start-now lanes (see ../lanes.md); BASE for every first task = daf8593.
T1 (lane P): implementer DONE_WITH_CONCERNS e31ec42 (make test-api 37 ok). Reviews: CR + AppSec + Database Optimizer.
T1 DB: approved with conditions (uncorrelated per-project subquery; fillfactor 80; last_used throttled 1 min in the later update query; optional revoked_by index; lock_timeout like 0027). Waiting for CR + AppSec before the fix round.
T1 CR: Approved (Minors: APIPrefix short input → '', expiry vs DB now(), down order note, ProjectIDs set doc). Waiting for AppSec.
T1 AppSec: APPROVE (Medium for T4: fingerprint from the VERIFIED hash + race test; Lows: fail-open on NULL token id → single TokenID helper + scanner; dbq JSON tags on sensitive cols → DTO test; DB CHECKs; per-IP invalid_token limiter must exist).
Ruling: pm_principal_project_ids body deviates from §5.8.4's literal text — uncorrelated subquery (DB review) + t.user_id/revoked_at conditions (AppSec defense in depth) — same result for valid tokens, stricter otherwise — cost if wrong: none.
T1 fix round 1 → a062862d39574f073. Carry to T2/T4 briefs: last_used throttle 1 min; fingerprint from verified hash + race test; TokenDTO-only serialisation test; TokenID helper; per-IP limiter.
T6 (lane E): implementer DONE_WITH_CONCERNS f783bbd (make test-api 37 ok, -race). Reviews: CR + AppSec.
T6 CR: Needs fixes (Imp: allow-host parser duplicated config vs webhooks → one implementation; Control defence not mutation-proven → injectable dialer test). Minors: transport hardening tests, ipv4Compat comment, test seams → injected Dialer, rename 'read', shared defaultLookup. Waiting for AppSec, then one fix round.
T6 AppSec: APPROVE with conditions. Rulings: M1 broad CIDRs refused (IPv4 shorter than /16, IPv6 shorter than /48) unless WEBHOOK_ALLOW_BROAD=1 — shared VM hosts mailcow/vaultwarden/erp-recap — cost if wrong: an operator needs one more env var; L1 floors add fd00:ec2::254/128, 100.100.100.200/32, 192.0.0.192/32; L2 refuse 6to4 (2002::/16), Teredo (2001::/32), 64:ff9b:1::/48 outright (isFloor still checks embedded v4); L3 resolve failure and blocked address look identical to the webhook owner (one code and message); the distinction stays only in server logs; L4 hairpin to the VM's public IP → README residual-risk note; Q2/Q3 accepted (README + .env.example in T26); comment: never enable HTTP/2 or keep-alive.
T6 fix round 1 → a8f76dbfb8476a7d2 (CR Imp: one allow-host parser; Control defence behavioural test via an injected dialer; CR minors).
T1 fix round 1: 3ae5b20 (uncorrelated + owner/revocation-checked fn; CHECKs incl. expires_at ≤ created_at+367d; fillfactor; make test-api 37 ok). Re-review DB afd21606ef2d41617 + AppSec a7e977fac5372e583.
T1 DB re-review: APPROVED. Waiting for AppSec re-review.
T1 AppSec re-review: APPROVE. Task 1: complete (commits daf8593..3ae5b20, review clean). Spec-deviation ruling recorded in rulings.md.
T2 dispatched to a062862d39574f073 (lane P, BASE 3ae5b20).
T7 (lane M): implementer DONE_WITH_CONCERNS 44f50f0 (make test-api 36 ok; 0030 up-down-up). Reviews: CR + Database Optimizer + AppSec.
T6 fix round 1: 0b4f747 (single parser config.ParseAllowHost; Control behavioural test; broad CIDR refusal + WEBHOOK_ALLOW_BROAD; floors; tunnels refused; uniform blocked_address). Re-reviews: CR a8670477f8ccc1881 + AppSec a846ed1ce3888d4cc.
T6 AppSec re-review: APPROVE. Low: ctx.Err() before mapping a resolve failure to errBlocked (timeout/shutdown must not read blocked_address) → one-line fix together with any CR re-review items. Info → T26 README: /16 like 172.17.0.0/16 includes docker0 host 172.17.0.1.
T6 CR re-review: both Importants ADDRESSED; new Minors (ctx error class; refused-delivery log rate; DisableKeepAlives test) → fix round 2 to a8f76dbfb8476a7d2.
T7 DB(+sec): APPROVE WITH CHANGES — Imp: import_ref length/NUL/empty (CHECK 1..200 + Go normalisation → 422/row warning, never 500). Its lock_timeout/NOT VALID suggestion is overruled by the no-lock_timeout ruling (scan is tens of ms at 100k rows). Minors: clamp SetItemArchivedAt at; RecordScope At for imported cycle items (burndown); down lossy note. Waiting for CR.
T7 CR: Needs fixes (no-open-status fallback drops ResolvedAt → wrong analytics; untested). CTE guard is not a scanner bypass (accepted). Fix round 1 → a72c6b667deb0029f (CR Imp + DB Imp import_ref hardening + clamps + RecordScope At check).
T6 fix round 2: 5378c6b (ctx error kinds; refusal log 1/host/reason/min; keep-alive test; testOptions). Re-review CR a8670477f8ccc1881.
T6 round 2 re-review: all ADDRESSED. Task 6: complete (commits daf8593..5378c6b, review clean). Lane E DONE — merges after 3b per X-1 (with or before lane P).
T7 fix round 1: 3ba4fad (open-status fallback; import_ref CHECK + NormalizeImportRef 422; clamp; scope at CreatedAt). Re-review CR a82e53b0e3ce95a0f + DB a254a2fe1df8136a2.
T7 DB re-review: all ADDRESSED. Minor → T8 brief: NormalizeImportRef should also reject Cf (bidi/zero-width) and U+2028/2029 since refs get rendered/exported. Waiting for CR re-review.
T7 CR re-review: all ADDRESSED. Task 7: complete (commits daf8593..3ba4fad, review clean). Carry to T8: normalise before checkImport (source + empty ref → 422 not 500); reject Cf/U+2028/2029 in refs; parsers always supply CreatedAt for closed issues.
T8 dispatched to a72c6b667deb0029f (lane M, BASE 3ba4fad).
T2 (lane P): implementer DONE_WITH_CONCERNS fcf15c1 (make test-api 38 ok; bench token +0.14 ms). Reviews CR + AppSec.
T8 (lane M): implementer DONE_WITH_CONCERNS 4af3933..828be5b (38 ok; fuzz 3M execs). Reviews CR + AppSec.
T8 review (CR+Sec): Needs fixes (High: column limit after record allocation → OOM from a small file; header names echoed raw). Fix round 1 → a72c6b667deb0029f.
T2 AppSec: APPROVE conditional. Ruling (Medium-1): fix, don't accept — count only DB misses; bounded LRU of sha256(raw) validated in the last ~10 min; while an IP is limited, only tokens in that set get a lookup (offices share one NAT) — cost if wrong: small memory. Ruling (Medium-2): binding merge/release gate — lane P merges into feat/fase-3 only after T3 (project limits) and T4 (G61 requester-email guards) are complete; already implied by X-1 (P merges after 3b) — recorded explicitly. Lows → same fix round: expired tokens count against a limiter; IPv6 keyed by /64; read-token pass in the route test; WWW-Authenticate: Bearer error="invalid_token". Waiting for CR.
T2 CR: Needs fixes (scanner evadable: sqlc.arg(x)::uuid, CAST, omitted TokenID). Fix round 1 → a062862d39574f073 (scanner hardening + NAT-lockout fix + AppSec Lows + CR Minors).
T8 fix round 1: 9b684c4. Ruling: accept replacing encoding/csv with an in-place bounded parser — measured encoding/csv peaks 157–285 MiB > the 128 MiB budget even with a pre-scan; grammar parity locked by a 10.5M-exec differential fuzz vs encoding/csv — cost if wrong: parser bugs (mitigated by the differential fuzz). Re-review a4a8ad9c33c95b49e (+ opus CR on the parser).
T8 re-review: Approved. Task 8: complete (commits 3ba4fad..9b684c4, review clean). Minors → T9 first commit: compare RowError.Line in the differential fuzz; header text compared; reuse scratch on blank rows; clearer message for >5000 blank padded lines; tab-separated detection.
T9 dispatched to a72c6b667deb0029f (lane M, BASE 9b684c4; T8 minors first).
T2 fix round 1: 0e2d8f7 (scanner hardened SQL+Go; NAT-safe limiter with 10-min validated-token LRU; IPv6 /64; WWW-Authenticate; drain; SP/TAB). Re-reviews CR a49efc7129ce965cc + AppSec a92f3850afdb00829.
T2 AppSec re-review: APPROVE (Low: cached-but-revoked token from a limited IP gets 429 not 401 → fold into T3's first commit). Waiting for CR.
T2 CR re-review: Approved. Task 2: complete (commits 3ae5b20..0e2d8f7, review clean). Minors → T3 first commit: 429→401 for cached revoked token; scanner flags inline Go SQL strings calling pm_principal_project_ids outside access/.
T3 dispatched to a062862d39574f073 (lane P, BASE 0e2d8f7; T2 minors first).
T9 (lane M): implementer DONE_WITH_CONCERNS e838a03 (T8 minors) + 4a32aa5 (Jira parser; 39 ok; fuzz). Rulings: comment-cap test via the list (CSV can't carry 1001 comment columns under the 500-column cap) — accepted; TAB separator accepted. Reviews CR + AppSec.
T9 review: Needs fixes (Important: link/label/component fan-out unbounded → memory). Rulings: support Custom field (Epic Link); Won't-Fix-like resolutions with a done-category mapping → first cancelled status (T11). Fix round 1 → a72c6b667deb0029f.
T3 (lane P): implementer DONE_WITH_CONCERNS 3d87111 (T2 minors) + eeeb1d4 (principal in every visibility check; 38 ok). Reviews CR + AppSec + Database Optimizer (DB runs make bench-search under the lock).
T9 fix round 1: ba17b80 (fan-out caps before allocation: peaks 827/496/477 → 54/28/26 MiB; cleaned names; Epic Link column; link_to_epic; stronger fuzz). Re-review a9951dafbc0cce66c.
T9 re-review: Approved. Task 9: complete (commits 9b684c4..ba17b80, review clean). Minor → T10 first commit: peak test variant with lower-case/padded keys.
T10 dispatched to a72c6b667deb0029f (lane M, BASE ba17b80).
T3 AppSec: APPROVE (no Crit/High/Med). L1 → add 'archive' to tokenPackages scanner list; I1 → OpenAPI doc (403 by id vs 404/[] in lookup/search for a token); I3 lookup generic plan → DB review. Waiting for CR + DB.
T3 DB: ACCEPT (search p95 50.2 ms vs 41 ms Fase 2, budget 100 ms). Minors: token variant in bench; generic-plan note for sqlc project lists; robust uncorrelated assertion. Waiting for CR.
T3 CR: Approved (fix #1 archive in scanner + report table line for SpecForUse before merge). Task 3: complete (commits 0e2d8f7..eeeb1d4, review clean). Corrections folded into T4's first commit; merge note: SpecForUse → canView(ctx, q, v.ProjectID, user) (principal), NOT auth.User{ID:}.
T4 dispatched to a062862d39574f073 (lane P, BASE eeeb1d4; T3 follow-ups first).
T10 (lane M): implementer DONE_WITH_CONCERNS 0c4bb7d (T9 minor) + 014aa9a (shared helpers) + 5ce3ce2 (Linear parser; 40 ok; peaks 22/18 MiB; fuzz 2.8M). Review CR+Sec a9951dafbc0cce66c (knows the Jira parser).
T10 review: Needs fixes (cycle days wrong for WIB → back-to-back cycles dropped; creator e-mail can leak into description; duplicated blocks). Ruling: Jira 'Duplicate'→cancelled heuristic change accepted (pin with a test). Fix round 1 → a72c6b667deb0029f.
T10 fix round 1: c89ba5d (WIB-snapped cycle days; reporter never an address; shared rows helpers; O(n log n) overlap). Re-review a9951dafbc0cce66c.
T10 re-review: Approved. Task 10: complete (commits ba17b80..c89ba5d, review clean).
T11 dispatched to a72c6b667deb0029f (lane M, BASE c89ba5d).
T4 (lane P): implementer DONE_WITH_CONCERNS 8361f25 (T3 follow-ups incl. create/move oracle) + 855bd12 (G61 no requester email via token; '(API)' label; 38 ok). Ruling: token cancel refused even if the mail cap would skip the email (conservative G61). Reviews CR a2b492f7b5d673845 + AppSec a570a06f09ddfacc5.
T4 AppSec: NEEDS WORK — High H1: G61 bypass via case-folded JSON keys (Requester_Email, ſ) — encoding/json matches case-insensitively, TopLevelKeys doesn't. Fix: decide from the decoded struct (Opt.Set), create fields → Opt/pointer; audit every TopLevelKeys use; regression tests for the 3 variants. Waiting for CR, then one fix round.
T4 CR: Needs fixes (Critical = AppSec H1). Ruling: the plan's TopLevelKeys mechanism for G61 is superseded — decide from what encoding/json populates; audit every exact-key check. Fix round 1 → a062862d39574f073.
T4 fix round 1: 7286301 (G61 from decoded fields; TopLevelKeys removed; audit clean; DecodeJSON unified; > 1 MiB always 413 — accepted). Re-reviews AppSec a570a06f09ddfacc5 + CR a2b492f7b5d673845.
T4 CR re-review: Approved (Minor: create re-decode with json.Unmarshal rejects trailing data → use Decoder; → T5 first commit).
T4 AppSec re-review: APPROVE. Task 4: complete (commits eeeb1d4..7286301, review clean).
T5 dispatched to a062862d39574f073 (lane P, BASE 7286301; T4 minor first).
T11 (lane M): implementer DONE_WITH_CONCERNS fcf4386 (40 ok; bench 5000 issues+20000 comments: preview 0.12 s, import 35.5 s ≤ 60 s). Token 403 row deferred to post-merge route test. Reviews CR + AppSec + Database Optimizer.
T11 DB: approve (35 s = ~60k round trips). Do #1 (status cache + block item numbers) now; #2 (batched/unnest inserts, 35 → 6–10 s) — decide after CR/AppSec on the project-lock duration. Minors: tx statement_timeout 90 s (no lock_timeout — it's a runtime tx, fine), ANALYZE after commit, auto-archive sweep on imported closed items (intended? → ruling).
T11 AppSec: approve with changes (M1 slow upload holds the import slot → read deadline before body, cleared before the tx; M2 35 s project lock can drain the pool). Ruling M2: BOTH — DB #1+#2 (status cache, block item numbers, batched/unnest inserts → target ≤ 10 s) AND a runtime `SET LOCAL lock_timeout` (10 s) for ordinary project mutations in mutation.Runner, 55P03 → 503 `project_busy` "Proyek sedang sibuk. Coba lagi sebentar." + Retry-After (this is a runtime tx setting, not a migration — the no-lock_timeout migration ruling doesn't apply) — cost if wrong: some writes get a retryable 503 during an import. Ruling auto-archive: imported closed items with an old ResolvedAt may be archived by the next sweep only if the project's auto-archive is on — intended (same rule as native items); mention in the import result. L1–L4 fixed. Waiting for CR.
T11 CR: Needs fixes (archived parent + open child breaks B3; stalled upload; realistic bench 56.8 s). Fix list task-11-fix1.md → fresh Backend Architect (lane M agent at ~630k context).
T5 (lane P): implementer DONE_WITH_CONCERNS 9fb43c5 + e99bc9b (token management, revocation, housekeeping, after-restore; 38 ok). Open question: rollback to Fase 2 with deactivate+reactivate keeps tokens. Reviews CR a2b492f7b5d673845 + AppSec a570a06f09ddfacc5.
T5 CR: Approved (Minors: title/name Cf/Zl/Zp → small commit; merge trap jobs_test; rollback note T26). Waiting for AppSec.
T5 AppSec: APPROVE. Closing commit → a062862d39574f073 (L1 no id/sort last; L2 name chars; L3 CLI revoke-tokens; T26 notes).
T5 closing commit: 3114371 (hidden projects {id:null,'Privat'} last; name chars; admin revoke-tokens CLI; notes). Re-review AppSec a570a06f09ddfacc5. Carry T20 (web): projects[].id may be null and repeated (not a React key). Carry T26: pre-reset backup restores the old password → also reset-password for compromised accounts.
T5 closing commit AppSec: L1–L3 ADDRESSED, APPROVE.
Task 5: complete (commits 7286301..3114371, review clean). Lane P (T1–T5) DONE @3114371, HOLD for the 3b merge (X-1).
Carry T26 (README): `admin revoke-tokens` without --email revokes EVERY user's tokens at once, no confirmation; sessions are not revoked → compromised account = `admin reset-password`.
T11 fix round 1: DONE_WITH_CONCERNS fcf4386..d91cb76 (test-api ok on d08c1cf; realistic 57.1 → 8.9 s, small 34.9 → 6.1 s). Re-reviews CR af8aad8b01917db35, AppSec ac3298334edddf885, DB af1f15a8de6dfe25f.
Merge notes: lockVisible touched by lanes M and P; make sqlc; add the velocity assertion for item 15 after the merge with 3a.
T11 re-review DB: APPROVE. Minors for the closing commit: lock_timeout 10 → 15 s + Retry-After 5; import tx lock_timeout 30 s → 503 project_busy; ANALYZE work_items, comments, item_status_history after commit, outside the lock. Waiting for CR + AppSec.
Merge note (lane M into feat/fase-3, after 3b): RequireEntityWrite (3b) must map 55P03 → 503 project_busy where it bypasses lockVisible. Test it.
T11 re-review AppSec: APPROVE WITH CHANGES (M1–L4 addressed). Closing commit must take N1 (drain r.Body before clearing the deadline, handlers.go:313, via bodyError + test) and N2 (comment author label through Reporter(), run.go:392-400). Waiting for CR.
T11 re-review CR: Approved. Closing commit → ac42b15ee3608408a (N1 drain body, N2 comment label, lock_timeout 15 s, import lock_timeout 30 s, ANALYZE). Carry T22: 503 project_busy also on the requester page. LEAVE: members handlers outside Runner.Run have no lock timeout (~9 s wait, acceptable).
T11 closing commit: c3a0b19 (40 ok). Accepted: slot released before the answer is written; ANALYZE adds ≤ ~4 s to large imports; Trello import keeps no lock limit. Re-review AppSec ac3298334edddf885.
T11 closing commit AppSec: APPROVE.
Task 11: complete (commits fcf4386..c3a0b19 on top of the T11 base, review clean). Lane M (T7–T11) DONE @c3a0b19, merges LAST (X-1).
Lane L opened: wt/f3c-l @5a19f6f. T13 dispatched (Backend Architect).
T13 (lane L): implementer DONE_WITH_CONCERNS ba09df2 (39 ok). Open: project_events CHECKs NOT VALID without VALIDATE (DB reviewer to judge). Reviews CR a2b492f7b5d673845, AppSec a570a06f09ddfacc5, DB af1f15a8de6dfe25f.
Carry T24: add the 0029 rows to TestFase3MigrationsOnLiveData. Carry T26 (README): never deploy while pg_dump/backup runs. Carry T14+: error_kind has no CHECK, Go keeps to the spec's five values.
T13 DB: approve (drop webhooks_due_idx, fillfactor 70). Waiting for CR + AppSec.
T13 AppSec: APPROVE (L1 a failed CHECK logs the whole row incl. the secret → truncate/validate in Go; L2 CHECKs on deliveries.error/error_kind now). Waiting for CR.
T13 CR: Approved (Minors: requester confirm case in the test; error_kind CHECK). Closing commit + T14 → a533fc9e77cb4d52a (same agent, T13 marked complete once the closing commit is checked in the T14 review).
T13 closing commit 5c13322 (checked within the T14 review). T14: implementer DONE_WITH_CONCERNS 89da721 (39 ok, -race ok; no RED run, 8 mutants caught). Reviews: fresh Code Reviewer + AppSec a570a06f09ddfacc5.
T14 AppSec: APPROVE with M1 to rule (ruled: e-mail + pause on reset). Lows: L3 create limiter 10/min/user before DNS; L4 description refuses Cf/Zl/Zp like token names. Waiting for CR.
T14 CR: Needs fixes (gap reason overwritten on resume now). T13 closing ADDRESSED → Task 13: complete (commits 5a19f6f..5c13322, review clean). Fix list task-14-fix1.md → a533fc9e77cb4d52a.
Task 13: complete (commits 5a19f6f..5c13322, review clean)
T14 fix round 1: DONE_WITH_CONCERNS 78da308 (39 ok, -race ok, RED shown). Added: caller's users row share-locked + session re-check in every webhook write. Re-reviews CR a72fabee96fa16767 + AppSec a570a06f09ddfacc5.
T14 re-review CR: APPROVE (Minors: negative pending fallback → max 0; ZWJ literal → escape, taken in T15's first commit). Waiting for AppSec.
T14 re-review AppSec: APPROVE (Lows N1 pause on Reactivate, N2 no host to ex-members, N3 per-user URL-change limit). Closing commit + T15 → a533fc9e77cb4d52a.
T14 closing dd74c56; T15: implementer DONE_WITH_CONCERNS 727951a (39 ok, -race ok). Open: relation.deleted resolved through relation_removed activities. Reviews CR a72fabee96fa16767 + fresh AppSec. T16 → fresh Backend Architect after the reviews.
T14 closing dd74c56 CR: ADDRESSED. Task 14: complete (commits 5c13322..dd74c56, review clean).
Task 14: complete (commits 5c13322..dd74c56, review clean)
T15 CR: Needs fixes (relation ids in the event payload; tests pin values, not only keys; resync without reason → reason null). Waiting for AppSec.
T15 AppSec: changes requested (M1: Intake-period events sent after accept, with requester PII from triage comments). Fix round 1 task-15-fix1.md + T16 → fresh Backend Architect (a533fc9e77cb4d52a at ~534k).
T15 fix round 1: DONE d27fab2 (39 ok) + two more leaks closed (edited triage comment; accept tx older than a triage comment → event seq order). Re-reviews CR a72fabee96fa16767 + AppSec abf02472934d463f1. T16 running (a83abc42b0c5abc0f).
T15 re-review CR: APPROVE (Minors: edit of a racing triage comment, status.name/category unpinned, wrap → taken in T16's first commit). Waiting for AppSec.
T15 re-review AppSec: approve (N1 narrow edit race → closing commit with T16).
Task 15: complete (commits dd74c56..d27fab2, review clean; N1 closing commit checked with T16)
T15 closing f504b05 + T16 1a98df1: DONE_WITH_CONCERNS (39 ok, -race x3; p95 15 ms commit→POST). Reviews CR a72fabee96fa16767 + AppSec abf02472934d463f1. T17 → a83abc42b0c5abc0f after the reviews.
T15 closing CR: ADDRESSED. T16 CR: Needs fixes (a webhook with attempt > 0 must count as slow; hold reset on version change; lasting own fault → last_error; log d.seq value; failover bound in the test). Waiting for AppSec.
T16 AppSec: approve (3 Low). Fix round 1 task-16-fix1.md, then T17 → a83abc42b0c5abc0f.
T16 fix round 1: DONE f2804e3 (39 ok). Re-review CR a72fabee96fa16767 (AppSec Lows checked there too).
T16 re-review CR: APPROVE (2 Minors → T17).
Task 16: complete (commits f504b05..f2804e3, review clean)
T17 (lane L): implementer DONE_WITH_CONCERNS 9a59c9c + f2f1f93 (39 ok). Prune formula ruled. Reviews: fresh CR, AppSec abf02472934d463f1, DB af1f15a8de6dfe25f.
T17 DB: approve, nothing to change (fillfactor 70 is already in 0029). Waiting for CR + AppSec.
T17 AppSec: approve (3 Low → task-17-fix1.md). Waiting for CR.
T17 CR: Approved (Minors). Fix round 1 → a83abc42b0c5abc0f. After it: integration branch feat/fase-3c (lanes L + M + feat/fase-3) → fresh Backend Architect; then web T20–T23 on it.
T17 fix round 1: DONE 5959eae (39 ok). Re-review CR a3c66294f311b1a1f. Integration branch feat/fase-3c opened (wt/f3c) → fresh Backend Architect.
T17 re-review CR: Approved, no new findings.
Task 17: complete (commits f2804e3..5959eae, review clean). Lane L (T13–T17) DONE @5959eae.
Integration feat/fase-3c @5f4c54e: DONE_WITH_CONCERNS (44 ok; vitest 1691; smoke E2E 52). Reviews CR a3c66294f311b1a1f + AppSec abf02472934d463f1. G36 gap ('created' activity lacks '(API)') → aedcbe6e7948f5d74. Web T20+T21 (f3c) and T22 (f3c-x) start in parallel.
Integration AppSec: approve (L1: add views to tokenPackages in T12). Waiting for CR.
Integration CR: Approved (merge sound). G36 fix must assert the created label. Carry: make bench-analytics again after T12 (principal function, generic plan).
G36 fix cdd8762: DONE (44 ok). Re-review CR a3c66294f311b1a1f.
G36 fix CR: Approved. Integration branch feat/fase-3c review-clean @cdd8762.
