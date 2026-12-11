# SDD ledger — plan: docs/superpowers/plans/2026-12-10-phase-1.md (originally run at /home/revdonz/Projects/pm-app; repo moved to ~/doni/pm-app on the VM 2026-12-11)

Spec: docs/superpowers/specs/2026-12-10-pm-app-design.md (reachable)
Branch: feat/fase-1 (created from main@2085690; isolation = feature branch in place, no worktree)

Ruling: work on branch feat/fase-1 in the main checkout instead of a git worktree — repo is brand-new with only docs, compose/ports are path-relative; user said "lanjut" — cost if wrong: none, branch can be moved to a worktree later.

## Agent roster (user CLAUDE.md: Agency Agents mandatory)
- Backend implementers: general-purpose (sonnet); Tasks 7, 9, 11, 17 on opus (concurrency/realtime). Task 2 implementer: Backend Architect (schema).
- Ruling (user asked "gak pake agency agent?", after Task 1 dispatch): from Task 2 on, every implementer is an Agency agent — Go backend Tasks 2-8,10,12-15: Backend Architect (sonnet); Tasks 9 & 17: Realtime Collaboration Engineer (opus); Task 11: Backend Architect (opus); web Tasks 16,18a-21: Frontend Developer; Task 22: DevOps Automator. Task 1 already running on general-purpose, kept — reviewed by Code Reviewer as usual.
- Web UI implementers (16, 18a-21): Frontend Developer.
- Task reviewer (spec+quality): Code Reviewer, every task.
- Security-sensitive tasks (3, 5, 13, 21): task reviewer = Application Security Engineer (same template, spec+quality+security); Code Reviewer still does final branch review.
- UI milestone visual review: UI Designer after 18b and after 21. E2E suite review: Test Automation Engineer before final review. Release claim: Reality Checker at the end.

## Pre-flight scan

| Tasks | Shared file/interface | Finding | Ruling |
|---|---|---|---|
| 1 ↔ 3 | config.Config ↔ httpx.ClientIP trusted prefixes | Task 1 field list omits TRUSTED_PROXIES although Global Constraints define it | Task 1 adds `TrustedProxies []netip.Prefix` parsed from `TRUSTED_PROXIES` with default `127.0.0.1/32,::1/128,172.16.0.0/12` |
| 1 ↔ 16 | Makefile targets `web`,`test-web`,`e2e` | web/ doesn't exist at Task 1; Task 16 owns e2e/e2e-reset | Task 1 writes dev-up/dev-down/api/test-api/sqlc/migrate only; Task 16 adds web/test-web/e2e/e2e-reset |
| 2 (sqlc) | `make sqlc` | sqlc binary not installed on machine | Makefile runs `go run github.com/sqlc-dev/sqlc/cmd/sqlc@<pinned version> generate` |
| 8 ↔ 9 | `Hub.BroadcastProjectsChanged` used by Task 8 before Task 9 exists | forward dependency | Task 8 defines `projects.Broadcaster interface{ BroadcastProjectsChanged() }` in Deps, nil-safe; Task 9 wires the hub |
| 5 ↔ 9 | members.Disconnector | no-op until 9 | as planned |
| 7 ↔ 10/11/12 | dispatcher.Notify after commit | handlers must wake after commit | callers use `db.OnCommit(ctx, dispatcher.Notify)` |
| 10 ↔ 11 | items.Hooks.OnRequesterEmailChanged | wired by server in Task 11 | as planned |
| 4 ↔ 11 ↔ 14 | mail.Worker onStatus | produced by 11, wired into main by 14 | as planned |
| 11 ↔ 12 | 12 modifies workflow/move.go to call notify.Create | import direction workflow→notify; notify must not import workflow | as planned; checked no cycle (notify imports items, projects only) |
| 12 ↔ 13 | comments.InsertRequesterComment, notify.Create | consumed by 13 | as planned |
| 16 ↔ 17 | apiFetch init has `mutationId` but signature type lacks it | type mismatch | signature is `RequestInit & {json?: unknown; mutationId?: string}` |
| 18b ↔ 19b | DropInterceptor | 19b supplies dialog interceptor | as planned |
| 15 ↔ 20b | trello fixture copied | as planned | — |

Per-task self-consistency: Tasks 1-22 checked — tests named in each task match the interfaces it produces; files created match files later modified. No plan-mandated empty tests found. Task 2 `TestSortKeyCollationIsC` must exercise the real `work_items.sort_key` column (not a temp table).

## Progress
Task 1: dispatched (base 2085690, implementer a70a1362e34b638ce, sonnet)
Task 1: implementer DONE fc31246; review dispatched (Code Reviewer a3700b16d1e162c7f)
Task 1: complete (commits 2085690..fc31246, review clean; trailer verified by controller)
Minor (Task 1, carried): bind dev compose ports 55432/1785/8785 to 127.0.0.1 + pin mailpit tag → folded into Task 2 dispatch; DecodeJSON accepts trailing data; 405 lacks Allow header; log "listening" before bind → final review list.
Task 2: dispatched (base fc31246, implementer a5b8866706c08642b, Backend Architect sonnet). Ruling: Task 2 adds 'migrate' subcommand + serve runs migrations + Deps.Pool — Makefile migrate target from Task 1 needs it; Global Constraints require serve to migrate — cost if wrong: trivial.
Task 2: implementer DONE_WITH_CONCERNS de3f2c5. Rulings:
- Ruling: db.WithTx/WithTxIso fn signature is `func(ctx context.Context, tx pgx.Tx) error` (not `func(pgx.Tx) error`) — OnCommit needs the ctx collector; brief was self-contradictory — cost if wrong: none, every later dispatch carries this signature.
- Ruling: sqlc option `emit_pointers_for_null_types` accepted (brief name invalid in sqlc 1.31.1). go.mod `go 1.25.11` accepted (toolchain auto-download; prod image golang:1.25 covers it). Makefile migrate sets BASE_URL: accepted.
Task 2: review dispatched (Code Reviewer ac96885b6d41af472)
Task 2: review → Needs fixes (2 Important: collation test not discriminating on musl postgres; WithTxIso no rollback on panic)
Task 2: minor (deferred): OnCommit with wrong ctx is silent no-op (doc/guard); callbacks unprotected from panic; nested WithTx collector semantics undocumented; no tests for schema constraints (key regex, one-pending partial unique, dedupe_key); confirmations UNIQUE(item_id, round); caddy 8780 on all interfaces; Migrate only handles URL DSNs
Task 2: fix round 1/5 (2 addressed, 0 open; commits de3f2c5..f6133fc)
Task 2: complete (commits fc31246..f6133fc, review clean)
Task 3: dispatched (base f6133fc, Backend Architect sonnet; reviewer = Application Security Engineer)
Task 3: implementer DONE_WITH_CONCERNS 36b937a. Extra file auth/users.go (shared CreateUser/DeriveHandle/ValidEmail) — accepted, Task 5 invite-accept must reuse it. Note for later dispatches: `make sqlc` may bump go.mod go directive (keep 1.25.11). Concerns argon2 concurrency cap / per-process rate limiter → for security reviewer.
Task 3: review dispatched (Application Security Engineer a80a64dcdae8c87a0, opus)
Task 3: review → Needs fixes (spec ❌ cookie not sliding; Important: unbounded argon2 params from stored hash; no concurrency cap on argon2 → unauth memory DoS). Trailer verified.
Ruling: add a coarse login limit 30/min per ClientIP across all emails (in addition to 10/min IP+email) — bounds credential stuffing and random-email DoS from one IP; spec silent; cost if wrong: an office behind one NAT hitting 30 logins/min (unlikely).
Task 3: minor (deferred): limiter per-process (doc); unbounded email length in limiter key; CreateUser handle race (→ carry into Task 5 dispatch: retry on handle unique violation); password min counts bytes not runes; BASE_URL not normalized; no server-level RequireOrigin test; failed slide write → 500 (should log+continue); ratelimit size() test helper in prod file. ⚠️ TRUSTED_PROXIES 172.16/12 → Task 22 must not publish api port.
Task 3: fix round 1/5 (4 addressed, 0 open — cookie slide, argon2 param bounds, argon2 semaphore, per-IP limit; commits 36b937a..b3af6d7)
Task 3: complete (commits f6133fc..b3af6d7, review clean). Interface change: Sessions.Lookup → (User, slid bool, error); Sessions.SetCookie shared; HashPasswordCtx/VerifyPasswordCtx + ErrBusy.
Task 3: minor (deferred): defer release() around argon2 IDKey; re-issued cookie test doesn't assert Secure.
Task 4: dispatched (base b3af6d7, Backend Architect sonnet)
Task 4: implementer DONE 447af1d (go-mail pinned v0.8.1 to keep go 1.25.11; at-least-once delivery accepted)
Task 4: review → Needs fixes (2 Important: batch lease expires before tail rows sent → double send across containers + unguarded outcome writes; failing onStatus → unbounded resend loop)
Task 4: minor (deferred): record() uses cancelled ctx on shutdown; Resend on live 'sending' row; last_error not truncated; backoff table test; NoTLS when no username in prod (warn); Enqueue To not normalized
Task 4: fix round 1/5 (2 addressed, 0 open — claim_token ownership + lease re-extend; hook-failure fallback; commits 447af1d..bf46c9c)
Task 4: complete (commits b3af6d7..bf46c9c, review clean). Note for Task 11: onStatus side-effects may be skipped if the hook fails (logged) — consumers must tolerate a missed update. Migration 0002_outbox_claim exists → next migration is 0003.
Task 4: minor (deferred): confirm SMTP sender honours ctx / socket deadline.
Task 5: dispatched (base bf46c9c, Backend Architect sonnet; reviewer = Application Security Engineer)
Task 5: implementer DONE_WITH_CONCERNS 7f7c1c4 (reset dedupe key per reset row id — accepted; mail worker start is Task 14)
Task 5: review → Needs fixes (Important: reset consume runs argon2 before token check → unauth DoS of login; deactivated admin's pending invites stay live. ⚠️ confirmed real gap: reset doesn't DisconnectUser → stolen session's WS survives reset)
Task 5: minor (deferred): reset timing side channel (low); no per-recipient reset throttle; concurrent invites same email both live; two admins deactivate each other → zero admins; duplicated session creation (add Sessions.CreateTx); redundant lookup after CreateUser; deactivated-email 409 untested + misleading comment; handle-race test weak; server_busy untested in members; superseded resets marked used_at. ⚠️ token in URL path: Caddy access logs + Referrer-Policy no-referrer on /invite/* and /reset-password/* → Task 16/22.
Task 5: fix round 1/5 (3 addressed, 0 open — reset token pre-check before argon2; expire deactivated admin's invites; disconnect on reset; commits 7f7c1c4..8408fcb)
Task 5: complete (commits bf46c9c..8408fcb, review clean)
Task 5: minor (deferred): SaturateArgonForTest in prod file imports testing → change param to interface{Helper();Cleanup(func())}
Task 6: dispatched (base 8408fcb, Backend Architect sonnet)
Task 6: implementer DONE_WITH_CONCERNS 10f8646. Note for Task 18a: web must pin fractional-indexing 3.4.0 exactly (same as vectors). Go errors on a>b (JS swaps) — accepted, stricter.
Task 6: complete (commits 8408fcb..10f8646, review clean; reviewer ran 200k-pair differential fuzz vs JS 3.4.0: 0 mismatches)
Task 6: minor (deferred): rank_test shadowing var `invalid`; comment why integerPart errors are ignored; explicit edge vectors
Task 7: dispatched (base 10f8646, Backend Architect opus — concurrency-critical)
Task 7: implementer DONE_WITH_CONCERNS 93786ad.
Ruling: Prune deletes a contiguous seq prefix per project (all events up to the highest seq older than cutoff) instead of strictly by created_at — created_at=now() is tx-start time and can go backwards vs seq, so literal deletion could punch holes that MinRetainedSeq can't detect → silent stale boards; cost if wrong: a few events slightly younger than 30d pruned early (harmless, forces resync).
Note for Task 9: hub Publisher must never block or panic (dispatcher Run has no recover).
Task 7: complete (commits 10f8646..93786ad, review clean — ordering/gap-free argument verified by opus reviewer)
Task 7: carry into Task 9 (load-bearing): (1) startup race — dispatcher's start snapshot happens in Run's first poll; main must wait for it before serving HTTP → add exported Start/Ready to Dispatcher in Task 9; (2) wrap PublishProject in recover (panic would crash the api); Publisher doc "must not block or panic"; (3) subscribe must read MinRetainedSeq/event_seq/LoadSince in one REPEATABLE READ tx or verify evs[0].Seq == since+1; (4) hub/client gap detection when dispatcher skips pruned seqs.
Task 7: minor (deferred): pruned-before-sent path untested; failing project isolation untested; EmitAndNotify silent no-op outside WithTx; Emit doc READ COMMITTED only; emit.go mixes write/read/retention; Emit accepts unknown type & null payload. ⚠️ Prune scheduling → Task 14.
Task 8: dispatched (base 93786ad, Backend Architect sonnet; reviewer = Application Security Engineer — private-project authorization)
Task 8: implementer DONE c9684c7
Task 8: review → Needs fixes (Important: private-project lockout/orphaning via privacy flip or last-member removal; TOCTOU between Require and write)
Ruling (overrides my earlier Task 8 decision "removing last member allowed"): flipping a project to private adds the acting admin to project_members in the same tx; removing the last member of a private project → 409 `last_member` "Proyek privat harus punya minimal satu anggota" — spec §7 never wants an unreachable project; cost if wrong: admin must add someone before removing self.
Ruling (cross-task, load-bearing): new `projects.RequireWrite(ctx, tx, user, projectID) *httpx.Error` = `SELECT … FROM projects WHERE id=$1 FOR NO KEY UPDATE` then CanView, at the START of every mutating tx (this task's mutations now; Tasks 10-13, 15 must use it). Reads keep Require. Rationale: privacy flips/member changes also lock the project row (they emit), so mutations serialize per project and the access check can't go stale; Emit's UPDATE on the same row is then lock-free (own lock). Cost if wrong: per-project mutation serialization (fine at team scale). Lock order: project row first, then item rows.
Task 8: minor (deferred): members endpoint vs snapshot list differ for public projects (doc); empty PATCH emits event; members_changed payload includes deactivated ids; two different 404 codes on label routes; invalid userId on member DELETE → 204; isUnique substring match on "key"; CanView ignores archived_at; X-Client-Mutation-Id uncapped; emoji not sanitized; test gaps (deactivated user_not_found, non-admin private label ops, broadcaster on PATCH/member, rows not closed).
Task 8: fix round 1/5 (2 addressed, 0 open — admin auto-member on private flip + last_member 409; RequireWrite row lock; commits c9684c7..650dfa2)
Task 8: complete (commits 93786ad..650dfa2, review clean)
Task 8: minor (deferred): concurrency test could poll pg_locks instead of 300ms window; last-member count includes deactivated users (private project with only a deactivated member is unreachable).
Task 9: dispatched (base 650dfa2, Realtime Collaboration Engineer opus; reviewers: Code Reviewer opus + Application Security Engineer sonnet for WS auth/access)
Task 9: implementer DONE_WITH_CONCERNS 9d39130. Accepted: NewHub(pool); new codes not_subscribed/internal/503 shutting_down.
Carry into Task 17 (load-bearing): resync_required and forbidden END the subscription — client must reload snapshot and resubscribe with since=null (resync) or drop the project view (forbidden).
Task 9: security review → Needs fixes (Important: no per-user/global WS connection cap, no inbound rate limit, subscribe snapshot txs unbounded on shared pool, presence O(M²) amplification). Waiting for Code Reviewer before fix round.
Task 9: minor (security, deferred): single-session logout lag ≤5min (DisconnectSession on logout or 60s check); revalidation DB error fails open unbounded; connect race (re-Lookup after register); BroadcastProjectsChanged to all; presence item_id not validated vs project; Origin order/scheme tests; test gaps (access loss during pending subscribe, DisconnectUser mid-subscribe, non-member never receives live events).
Task 9: code review → Approved (handoff race-free by construction; lock ordering, close paths, fail-closed verified).
Ruling: promote Code Reviewer Minors 1 (pending flush → 1013 instead of resync), 3 (idle timeout kills healthy conn during long subscribe), 4 (doc: error `internal` ends subscription), 5 (dispatcher stops before graceful drain → stale boards during deploy) into Task 9 fix round 1 — they directly affect review focus #2 (convergence) and the protocol Task 17 builds on; cost if wrong: one extra small fix diff.
Task 9: minor (deferred): effective send queue ~2×256 / close delay; serve cleanup not deferred (panic → ghost sub); keepalive Lookup no timeout & slides session; idle vs shutdown both 1001; two fixed sleeps in tests.
Task 9: fix round 1/5 (A-E addressed; new Important N1: presence from a pending (unauthorized) subscription broadcast to members; commits 9d39130..9c38172)
Ruling: include N2 (subscribe worker panic now crashes process — regression of net/http per-conn recover) and N4 (protocol doc overbroad on which errors end a subscription — Task 17 builds on it) in round 2; cost if wrong: tiny diff.
Task 9: minor (deferred): N3 no semaphore test (9 sequential subscribes would catch a leak); N5 subscribeQueueSize comment wrong; direct sends to other live subs can still 1013 during paced replay; client ping frames not rate-counted.
Task 9: fix round 2/5 (N1 presence-before-authz, N2 worker panic recover, N4 doc — all addressed; commits 9c38172..6f24d6e)
Task 9: complete (commits 650dfa2..6f24d6e, review clean after 2 rounds)
Task 9: minor (deferred): removePresenceLocked broadcasts an unchanged frame when a hidden pending entry is dropped (low info leak: "someone tried").
Task 10: dispatched (base 6f24d6e, Backend Architect sonnet)
Ruling: new package `internal/richtext` (PlainText, ValidateDoc) created in Task 10; Task 12's comments.PlainText/ExtractMentions live there or delegate to it — avoids duplicating the TipTap walker; cost if wrong: trivial move.
Ruling: X-Client-Mutation-Id capped at 64 chars (longer → 422 invalid_mutation_id) from Task 10 on.
Ruling: clearing requester_email while item is in awaiting_confirmation → 422 requester_required (would strand the confirmation).
Task 10: implementer DONE_WITH_CONCERNS 597a876 (no strict RED run — tests written alongside code).
Carry into Tasks 11-15: items.EmitItem/Insert/LogActivity call events.Emit WITHOUT waking the dispatcher — every handler tx must register db.OnCommit(ctx, dispatcher.Notify) once. LoadSnapshot takes projects.ItemLoader (wired via Handlers.WithItemLoader). server.Deps.ItemHooks exists. 409 body {"error":…,"item":DTO}.
Task 10: review → Needs fixes (Important: PATCH re-validates kept assignees → deactivated assignee blocks edits; DTO emitted before hooks run → stale last_email/confirmation at same version)
Ruling: add to Task 10 round 1 — (a) soft DELETE also revokes requester_links and cancels a pending confirmation in the same tx (else Task 13/14 could confirm/auto-close/email a deleted item); (b) Insert must not silently drop assignees/labels via ignored dedupeIDs error (Task 15 importer builds on it). Cost if wrong: small diff.
Task 10: minor (deferred): applyPatch takes *Handlers (pass Hooks); GetStatusInfo on every PATCH; requester_name silently dropped without email; ParseAddress accepts dotless domains (product decision); require.NoError in goroutines + missing order assertion in concurrent test; ValidateDoc accepts non-object content elements; no test that dispatcher is notified after commit.
Task 10: fix round 1/5 (4 addressed, 0 open; commits 597a876..d068b5b). Controller ran full make test-api after fix: all 12 packages ok.
Task 10: complete (commits 6f24d6e..d068b5b, review clean)
Task 10: minor (deferred): on HTTP create, activity.created precedes item.created in seq (client must tolerate activity for unknown item — note for Task 17); create reload only when OnAssigned ran.
Task 11: dispatched (base d068b5b, Backend Architect opus). Rulings for Task 11:
- Move locks the project row itself (FOR NO KEY UPDATE, idempotent if caller's RequireWrite already did) then the item row — so requester/system callers (Tasks 13/14) keep lock order without RequireWrite.
- Same-status move = reorder only (no confirmation logic, no status_changed activity; still version bump + item.updated).
- Member move from awaiting → done without close reason (requester email present) → 422 confirmation_pending (rule 1 redirect would be a no-op).
- Every DTO-visible change bumps work_items.version (incl. email status hook and resend) so clients' version dedupe never drops it.
- Email onStatus hook: lock project row, then item row, bump version, emit item.updated, log email_failed on failed.
Task 11: implementer DONE_WITH_CONCERNS 3f4f946. Interface: `workflow.New(renderer, baseURL, dispatcher) *workflow.Service` with methods Move, SendAwaitingEmail, SendDeveloperReply, SendCancelled, EmailStatusHook(). Migration 0003 (outbox item index) exists → next is 0004.
Ruling: one *workflow.Service built in main and passed via server.Deps.Workflow (Tasks 12-14 use Deps.Workflow; Task 14 wires wf.EmailStatusHook() into the mail worker) — single instance; cost if wrong: trivial.
Task 11: review → Needs fixes (spec ❌ Deps.Workflow single instance missing — my ruling came after dispatch).
Ruling: promote Minor 1 (resend can re-mail a superseded email with old note/link → must only resend when the item's current last_email is failed and to current address) and Minor 5 (Move doc: full lock order project→item→confirmation; callers must not hold a confirmation lock) into round 1 — user-visible wrong email / Tasks 13-14 build on the doc.
Ruling for Task 14 (load-bearing): ExpireDue selects due confirmation ids WITHOUT row locks (advisory lock guarantees single runner), then one tx per item calling Move (Move locks project→item→confirmation, ErrStale guarantees single effect). Plan's "FOR UPDATE SKIP LOCKED then Move" would invert lock order vs requester clicks → deadlock.
Ruling for Task 13: requester action on a still-pending round after expires_at but before the job ran is accepted (lenient; Move has no expires check). Cost if wrong: a requester confirms a few seconds "late" — harmless.
Task 11: minor (deferred): email-change round attributed to "Sistem" (hook has no actor); EmailStatusHook branches untested (non-requester kind, older email, retrying); no test for requester/system with bad target; orphan link if dedupe conflict.
Task 11: fix round 1/5 (3 addressed; new Important: resend locks last outbox row at any status → inversion with worker (outbox→project→item); commits 3f4f946..6a41b59)
Note for Task 14 doc: outbox row sits BEFORE project in the worker hook's lock order (worker only holds queued/sending rows; nobody else locks those after project).
Task 11: fix round 2/5 (1 addressed, 0 open; commits 6a41b59..8ac2d9f)
Task 11: complete (commits d068b5b..8ac2d9f, review clean after 2 rounds)
Task 12: dispatched (base 8ac2d9f, Backend Architect sonnet; reviewer = Application Security Engineer — notification/mention privacy)
Task 12: implementer DONE_WITH_CONCERNS 8f3514c (no strict RED). server.Deps.Notify; workflow.SetNotifier; items.Handlers.WithCommentLoader; migration 0004 → next 0005. requester_replied kind exists, Task 13 calls it.
Task 12: review → Needs fixes (Important: deleted/edited comment text stays readable via notification data.excerpt)
Ruling: promote Minor "mention toggle spam + no mention cap" (email amplification) and "edit/delete on comment of just-deleted item" (LockComment join) into round 1 — cheap, user-facing abuse/consistency; cost if wrong: small diff.
Carry into Task 13 (load-bearing): requester reject/reply must call notify.Create(KindRequesterReplied) to assignees ∪ followers (build the union explicitly); InsertRequesterComment doesn't notify/validate/limit text — Task 13 validates (non-empty, ≤ 5000 chars) and notifies.
Task 12: minor (deferred): queued notification emails ignore later access loss (re-check in worker for kind=notification); notifications pagination cursor on created_at only (use (created_at,id)); 400/413/422 before RequireWrite leaks existence (repo-wide convention issue); untested: mention of deactivated user, removed follower status_changed; SetNotifier must be called by any future Deps.Workflow constructor.
Task 12: fix round 1/5 (3 addressed, 0 open; commits 8f3514c..375a7ea)
Task 12: complete (commits 8ac2d9f..375a7ea, review clean)
Task 12: minor (deferred): excerpt join could add AND c.item_id = n.item_id (defence in depth); mention dedupe depends on notifications rows never being pruned. (No pre-release data exists → no migration for old excerpts needed.)
Task 13: dispatched (base 375a7ea, Backend Architect opus; reviewer = Application Security Engineer opus — public endpoint)
Rulings for Task 13: lock project→item first (helper), re-validate the link under the item lock before acting, then Move (idempotent locks); member authors shown to requester as "Tim developer"; Cache-Control: no-store; requester text trim, 1..5000 chars.
Task 13: implementer DONE_WITH_CONCERNS 2516a49. workflow.LockItem exported (project→item). mail.Renderer.AppName().
Ruling (to apply in Task 13 fix round): reply empty → 422 comment_required "Tulis pesan Anda dulu" (reject keeps "Tulis apa yang belum sesuai"); requester_replied Excerpt truncated to 200 runes like member comments; confirm body rejects unknown `comment` field (separate request structs per action).
Task 13: review → Needs fixes (spec ❌ / Important: 403 bad_origin on /api/r/* lacks Referrer-Policy + Cache-Control)
Ruling (Task 13 round 1 additions): reply empty → "Tulis balasan Anda dulu"; requester_replied excerpt (frame+email) truncated to 200 runes; per-action request structs (confirm rejects `comment`); reject NUL/control chars (except \n \t) → 422 invalid_comment; per-link reply/reject budget 5/min per token hash → 429; thread requester comments filtered to the item's CURRENT requester_email (member to_requester replies still shown — no recipient column; accepted); Move doc: item lock via LockItem is fine.
Task 13: minor (deferred): GET tx not DB-enforced read-only (pgx.ReadOnly); reply double-submit → page task must disable button in flight; Caddy/Next logs may contain /r/{token} → Task 21/22.
Task 13: fix round 1/5 (7 addressed, 0 open; commits 2516a49..00876d2)
Task 13: complete (commits 375a7ea..00876d2, review clean)
Task 13: minor (deferred): move.go over-long comment line; member to_requester replies to a previous requester stay visible (accepted, no recipient column).
Task 14: dispatched (base 00876d2, Backend Architect sonnet)
Task 14: implementer DONE_WITH_CONCERNS c5c4665 (ExpireDue(ctx,pool,wf,now); x/sync direct dep; no observed RED)
Task 14: review → Needs fixes (Important: advisory-lock release not verified (re-entrant session locks); concurrency test probabilistic)
Task 14: minor (deferred): lock-query error path releases conn without unlock (close instead); ignore unlock bool; missing tests per-row failure isolation / loop caps / real prune via DefaultJobs; comment on all-stale batch stop; single-const block. ⚠️ pool size ≥ ~4 (check config / Task 22).
Task 14: fix round 1/5 (2 addressed, 0 open; commits c5c4665..9fa9672)
Task 14: complete (commits 00876d2..9fa9672, review clean)
Task 14: minor (deferred): advisoryHeld test helper not DB-filtered; runner conn Close without timeout.
Task 15: dispatched (base 9fa9672, Backend Architect sonnet)
Task 15: implementer DONE_WITH_CONCERNS 18c81e2. Carry into Task 20a: label colour picker must use the same palette as importer's Trello-colour map (api/internal/importer/trello/import.go) — single source; consider exporting it.
Task 15: review → Needs fixes (Important: 20 MiB body decoded fully before 5000-card check → ~1GB heap; actions/members uncapped; maxTextRunes doesn't keep doc under MaxDocBytes → whole import 422 / oversized comment docs stored)
Task 15: minor (deferred): string pos → not_trello; duplicate card ids import comments twice; parseTime falls back to time.Now() inside sort comparator; no trailing-data check; test gaps (exactly 5000, dup ids, rollback incl. labels); palette not shared.
Task 15: fix round 1/5 (2 addressed, 0 open; commits 18c81e2..844c6af). Controller ran full make test-api: all ok.
Task 15: complete (commits 9fa9672..844c6af, review clean)
Task 15: minor (deferred): TestParseBoardStopsAtCap vacuous; top-level keys now case-sensitive; closing } not consumed.
== Backend (Tasks 1-15) complete. ==
Task 16: dispatched (base 844c6af, Frontend Developer sonnet). Rulings: apiFetch init type includes mutationId; ?next= must be a same-origin path (starts with "/", not "//" or "/\\") — open-redirect guard; Referrer-Policy no-referrer on /invite/* and /reset-password/* via next.config headers (Task 5 ⚠️); e2e via Playwright webServer reuseExistingServer + Makefile e2e-reset using `docker compose exec postgres psql` (psql not installed locally); e2e api must own port 8781 (fail fast if busy).
Task 16: implementer DONE_WITH_CONCERNS 1dbb9a6 (on-accent token added for dark AA; pastel chip bgs chosen; Playwright 1.62.0 pinned)
Task 16: code review → Needs fixes (spec ❌ 44px targets in drawer; Important: apiFetch non-JSON 2xx/AbortError break ApiError contract; logout redirects on failure; logout vs layout 401 race). ⚠️ --shadow-card self-referencing @theme var. Waiting for UI Designer before fix round.
Task 16: minor (deferred): safeNext extra test cases; ThemeToggle no optimistic rollback; system theme no matchMedia listener; duplicate Sidebar mount/ids; h2 accessible name noisy; Chip 11px off scale; Makefile port check after e2e-reset; unsafe-next E2E assertion loose; /login doesn't redirect authenticated users.
Task 16: UI Designer → PASS WITH FIXES (Important: <44px targets (Button md, ThemeToggle, Dialog close); input border 1.24 contrast fails 1.4.11 → --border-strong; theme default ignores OS; drawer no visible close). Approved: --on-accent, pastel chip bgs, danger/success tokens. Screenshots in scratchpad/ui16/.
Ruling: users.theme DB default → 'system' (migration 0005) and init script falls back to system; also add --accent-2 token (no hard-coded #a78bfa) and non-admin empty-state next step — cheap UI polish folded into round 1.
Task 16: minor (deferred, UI): bg-accent/15 on bg 4.36; input error icon; header logo tile; --shadow-pop; password/kata sandi copy consistency; tight word spacing check on real browser; --toast-border when toasts land (Task 17).
Task 16: fix round 1/5 (8 addressed, 0 open; commits 1dbb9a6..3e3c951). Migration 0005 (theme default system) → next 0006.
Task 16: complete (commits 844c6af..3e3c951, reviews clean: Code Reviewer + UI Designer)
Task 16: minor (deferred): logout error <p> sibling never auto-dismisses; init script catch → light ignores OS when localStorage throws; window-focus refetch race narrow.
Task 17: dispatched (base 3e3c951, Realtime Collaboration Engineer opus)
Task 17: implementer DONE_WITH_CONCERNS 75fd684. Ruling: rollback = replay remaining optimistic patches over server state (rebase) instead of stored inverse — correct under concurrent remote changes; accepted.
Carry into 18a/18b: board decides flash vs toast via ProjectSync.onRemoteChange; call flashRemote / toastQueue.push / useProject. Carry into 19a: seed comments/activity from GET /api/items/{id} with version guard (ProjectSync only has event-fed comments/activity).
Task 17: review → Needs fixes (spec ❌ project-level presence never sent; Important: echoes dropped during pending reload; reload keeps comments/activity/tombstones; stale board looks live during reload w/ endless retry; race guards untested)
Ruling: promote notificationStore.reset() on teardown (previous user's notifications leak to next user in same tab — privacy) and dropping queued presence frame in sendSubscribe into round 1.
Task 17: minor (deferred): one cmid / several events (comment vanishes a frame); openProject during render (Activity/SSR); unread-count refetch race; resume backlog fires onRemoteChange per change (board task note); compute() cost.
Task 17: fix round 1/5 (7 addressed, 0 open; commits 75fd684..85418c1)
Task 17: complete (commits 3e3c951..85418c1, review clean)
Ruling: carry 3 ProjectSync minors into Task 18a (board uses confirm/optimistic heavily): (a) drop recorded echoes only when snapshot.seq >= echo seq; (b) confirm(cmid,{item}) after a reload must not resurrect an item absent from the snapshot unless dto.version is newer than the snapshot; (c) live replay with seq <= lastSeq carrying a pending cmid → removePending. Carry into 19a: seed item detail only once status === 'ready' (seed before first snapshot is wiped).
Task 17: minor (deferred): token check in failure branch untested; teardown resets latest on every stop; dispose leaves queued presence frame.
Ruling (18a): card email status labels — sent→"terkirim", failed→"gagal", queued/sending→"mengirim…" (DTO has no attempts count; "mencoba ulang" can't be distinguished).
Task 18a: dispatched (base 85418c1, Frontend Developer sonnet)
Task 18a: implementer DONE_WITH_CONCERNS 74ac24f. E2E note for later tasks: login rate limit (10/min IP+email, 30/min IP) → specs must reuse storageState per user (log in once per file/worker).
Task 18a: review → Needs fixes (spec ❌ quick-add failure/rollback path untested; Important: between(last) throws outside try → unhandled rejection)
Ruling: also fold in (cheap) — malformed %-route key URIError → "Proyek tidak ditemukan"; rank.ts vector unit test; comment documenting (b) residual gap.
Task 18a: minor (deferred): tombstone side effect of (b) for stale lower-seq snapshot; disabled input drops focus on resync; silent drop of 2nd Enter while POST in flight; lost response → duplicate on retry; h3 under h1; shared module for EMPTY_PROJECT_TEXT/AssigneeAvatars/type-chip tones; E2E gaps (Dibatalkan expand, List default <768); remote setTimeout not cleared.
Finding (controller): rank vectors.json has 0 valid two-bound (a,b) cases — Task 6 generator's 'random pairs between existing keys' missing (Task 6 reviewer's 200k fuzz verified the port, but no in-repo regression guard for two-bound Between, which 18b drag-and-drop relies on). Ruling: dispatch a Task 6 follow-up after 18a closes: regenerate vectors with ≥100 two-bound pairs, Go + web rank tests consume them.
Task 18a: fix round 1/5 (5 addressed, 0 open; commits 74ac24f..b046c99)
Task 18a: complete (commits 85418c1..b046c99, review clean)
Task 6-followup: dispatched (base b046c99, Backend Architect sonnet) — two-bound rank vectors.
Task 6-followup: complete (commits b046c99..e59c860, review clean; 320 two-bound vectors; Go+web pass unchanged)
Task 6-followup: minor (deferred): rank.test.ts vectors path depends on cwd (use import.meta.url); 16 duplicate pairs; stale "copied from" comment.
Task 18b: dispatched (base e59c860, Frontend Developer sonnet). Rulings: second E2E user via admin invite API + Mailpit API token + accept (per spec run, unique email); "api restart" must be a real restart — Makefile e2e runs the api under a small supervisor script that restarts it when killed, exposing its PID file to tests; DnD keyboard sensor for a11y; drag disabled while resyncing; mutation errors → rollback + toast with API message.
Reviewers for 18b: Code Reviewer (gate) + UI Designer (milestone visual) + Test Automation Engineer (realtime E2E quality), in parallel.
Task 18b: implementer DONE_WITH_CONCERNS 251a8f3 (MouseSensor+TouchSensor; move errors inline alert; make e2e 30/30 twice)
Task 18b: code review → Needs fixes (spec ❌ concurrent test checks 2s not 1s from later response; Important: lost move response locks card forever (no fetch timeout); rejecting interceptor unhandled; drop discarded silently if resync starts mid-drag). Accepted: MouseSensor+TouchSensor, inline alert for own errors. Waiting for TAE + UI Designer.
Ruling: binding focus #2 says 1s → concurrent test asserts <1000ms from the later response (brief's 2s overruled by the spec constraint). If it proves flaky, report numbers to controller.
Task 18b: minor (deferred): supervisor SIGTERM race before child=$!; INT trap comment; restartApi should verify /proc cmdline; reconnect banner assertion weak; disabled cards not drop targets; gap drops append to end; void project param; focusCard 60ms timeout; aria-roledescription English; mobile tabs Home/End; ListView move column off-screen on phones; re-celebrate between done statuses; helpers.ts comments.
Task 18b: UI Designer → NOT passed. Critical C1: sr-only spans in non-relative overflow-x containers widen the document (scrollWidth 2279@1440, 1047@390) → window scrolls during drag autoscroll (wrong drop target) and mobile layout breaks; fix verified by injection (relative on Board.tsx:285,350, ListView.tsx:129) + scrollWidth e2e assertion. Important I1-I9: mobile tab contrast 4.36; mobile List drops key info (stacked cards <md); countdown "sisa 8 hari" (useNow stale + ceil); first-load error dead end; empty project repeats 8x + ✨; mobile skeleton mismatch; only 4/7 columns visible at 1440 (narrower/auto columns, empty columns shrink, edge fade); word spacing check on real HW; desktop grab cue / move menu on hover + clearer drop ghost.
Task 18b: minor (deferred, UI): token hint on board quick-add; list priority chip + header label; reconnect banner layout shift; presence ring-white in dark; toast "melakukan N perubahan"; awaiting card meta row + Mail icon + <2 days tint; chip 12px; mobile tab edge fade + long-press hint; quick-add suggestions max-h; dark border separation; skeleton dark visibility; error copy with card key.
Task 18b: TAE → Needs fixes (I1 reconnect test never exercises resume/stale; I2 1s timer optimistic — measure in-page; I3 concurrency not asserted; I4 login-rate headroom thin → global setup storageState). Suite 30/30 deterministic, tests 1,2,4,5 fail without WS push.
Task 18b: minor (deferred, E2E): 500ms toast sleep; Mailpit fetch timeouts + search API; stale-pid cleanup after SIGKILL; failure artifacts (screenshot/video/html reporter/api log); serial-mode note for restartApi; WIDE viewport coupling.
Task 18b fix round 1 dispatched: code-review A-D + UI C1, I1-I7, I9 + TAE I1-I4. I8 (word spacing) deferred — verify on real hardware first.
Task 18b: fix round 1/5 (A,B1-B4,C1-C6,C8,D1-D4 addressed; C7 open — Menunggu Konfirmasi ~half clipped at 1440 with non-empty first columns; commits 251a8f3..705c341). Measured: B sees A's move 17-25 ms; concurrent convergence 27-43 ms.
Ruling (round 2 adds): dnd measuring strategy Always (rects stale after empty-column resize); empty-project CTA on phone switches to To Do tab first; priority chips use lucide icons not emoji (spec: emoji only types/columns) in Card + List; phone list gets a sort select; hide "Tekan N" hint on touch (hover:none).
Task 18b: minor (deferred): Coba lagi no busy feedback; arrivedAt comment; hold fallback timer not cleared; hover-only move menu invisible on touch tablets md+ (gate with hover:hover).
Task 18b: fix round 2/5 (6 addressed, 0 open; commits 705c341..d6c5331). make e2e 41/41.
Task 18b: complete (commits e59c860..d6c5331; Code Reviewer + UI Designer + Test Automation Engineer findings resolved in 2 rounds)
Task 18b: minor (deferred): ListView fragment indentation; MeasuringStrategy / hover:none untested.
Task 19a: dispatched (base d6c5331, Frontend Developer sonnet). Rulings: description 409 prompt name = actor of the latest remote item.updated for that item if known, else "orang lain" (DTO has no updated_by, description edits log no activity); no item delete UI in 19a (not in brief).
Task 19a: implementer DONE_WITH_CONCERNS 2adcd1c. Ruling: modal side sheet (focus trap, board aria-hidden) accepted — avoids races between outside clicks/drags and URL changes; cost: board not interactive while panel open.
Task 19a: review → Needs fixes (spec ❌ mention options <44px; Important: unsaved description lost on Esc/close/switch; date input PATCHes per keystroke)
Ruling: promote cheap minors into round 1 — "Muat versi terbaru" loads live store item; Ctrl/Cmd+Enter honours dirty/conflict gates; savingRef double-save guard; phone keyboard shouldn't pop on open (focus heading); close URL without bare "?".
Task 19a: minor (deferred): timeout echo shows own text as remote; conflict names wrong actor (any item.updated); activity sort by created_at string; editor ARIA (aria-expanded on textbox); concurrent label/assignee toggles after rollback; test name contradiction; confirm(newMutationId) as putServerItem; auto-scroll untested; activity briefly empty after resync; skeleton vs text loading.
Task 19a: fix round 1/5 (8 addressed + dirty-on-open bug fixed, 0 open; commits 2adcd1c..7538860). make e2e 49/49.
Task 19a: complete (commits d6c5331..7538860, review clean)
Task 19a: minor (deferred): phone onOpenAutoFocus with unknown key focuses nothing; save gate reads render-state dirty (use dirtyRef); Esc in dirty editor silent; focus after "Lanjut menyunting"; Back/forward navigation drops dirty draft (beforeunload/navigation guard).
Task 19b: dispatched (base 7538860, Frontend Developer sonnet). Rulings: drop awaiting→done opens CloseWithoutConfirmationDialog directly (server would 422 confirmation_pending); AwaitingDialog without requester email shows name/email fields and PATCHes the requester before moving; "dikirim ke pemohon" tag uses lucide Mail icon (emoji only for types/columns); Pemohon badge tinted.
Task 19b: implementer DONE_WITH_CONCERNS e3c2fb3 → controller amended commit message trailer only (Sonnet→Opus per Global Constraints; local unpushed) → 58f45b8. Accepted: dialogDropInterceptor(openDialog, categoryOf). Ruling for fix round: add author_label to comment DTO/payload (Go) so imported Trello system comments show their author.
Task 19b: review → Needs fixes (spec ❌ "Pemohon" badge untested / test overclaims; Important: same-column reorder in Done/Dibatalkan opens workflow dialog; server memberPlan redirects done→awaiting before the reorder check → Done reorder with requester email restarts a confirmation round (Task 11 server bug)).
Ruling (round 1): client guard same status → {} + Go memberPlan returns reorder plan when to.ID == cur.StatusID before done→awaiting redirect (+ workflow test: Done reorder with email creates no round, no email); add author_label to comment DTO/payload (Go) + UI uses it; promote cheap minors: timeout wording "Belum pasti terkirim" (don't invite duplicate resend), checkNote counts trimmed, unknown email kind → generic Indonesian label, unchanged comment edit box not dirty.
Task 19b: minor (deferred): interceptor decides from drop-time item (requester added concurrently → silent redirect); note lost when PATCH ok but move fails; RequesterSection drafts unguarded; comments ordering by created_at string + client-clock temp.
Task 19b: fix round 1/5 (4 addressed, 0 open; commits 58f45b8..70a6ca4; incl. Go memberPlan reorder fix + author_label). make e2e 58/58.
Task 19b: complete (commits 7538860..70a6ca4, review clean)
Note: subagent sessions see a Sonnet attribution reminder — every dispatch must state the exact trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; final check all trailers before finishing.
Task 20a: dispatched (base 70a6ca4, Frontend Developer sonnet). Rulings: no pending-invites list (no API); label palette mirrors importer's Trello colour map (single TS constant, documented source); public project settings explain members list semantics; notification requester style uses Mail icon (no ✉️).
Task 20a: implementer DONE 2d8f4ec (make e2e 65/65)
Task 20a: review → Needs fixes (Important: deactivation E2E readiness gate vacuous — may pass via 401-on-connect rather than live kick). ⚠️ server items already verified in Task 8 reviews (members list for viewers; label routes resolve project + RequireWrite; no admin bypass).
Ruling: promote cheap minors — "Tandai semua dibaca" enabled when notificationStore.unreadCount > 0; name-save failure keeps typed input; projectKey suggestion skips leading digit words properly ("3D Printing" → valid key); palette parity test asserts entry count.
Task 20a: minor (deferred): markAll closure snapshot + before cursor equal timestamps + "Muat lebih banyak" untested; useUpdateMe onSuccess overwrites whole user; admin.spec name test refills same name; label ops refresh only via socket; project settings form not resynced from remote; msg helper duplicated; 422-line settings page.
Task 20a: fix round 1/5 (5 addressed, 0 open; commits 2d8f4ec..3581660). make e2e 65/65.
Task 20a: complete (commits 70a6ca4..3581660, review clean)
Task 20b: dispatched (base 3581660, Frontend Developer sonnet). Rulings: member mapping options = snapshot members (assignable set) so server invalid_mapping can't trigger from UI choices; list option "Lewati" omits it from list_map; client size check 20 MB; closed Trello lists not offered for mapping (their cards count as skipped).
Task 20b: implementer DONE_WITH_CONCERNS 49cf7a0 (make e2e 68/68; network errors treated as uncertain like timeout — accepted)
Task 20b: complete (commits 3581660..49cf7a0, review clean — Approved first pass)
Task 20b: minor (deferred): __proto__/constructor list ids in plain object maps (use Map/Object.create(null)); duplicate list/member ids; "Impor" enabled with 0 to import; no-done-status skipped mismatch; file pick race + "Membaca…" state; client 20MB vs server body 20MB (use ~19MB or check stringified length); focus effect on first mount; trello tests for dup ids/__proto__.
Task 21: dispatched (base 49cf7a0, Frontend Developer sonnet; reviewers: Application Security Engineer (public page) + UI Designer (milestone)). Rulings: /r route outside (app) group — no /api/me, no WebSocket, no session use; next.config headers for /r/:path* → Referrer-Policy no-referrer, Cache-Control no-store, X-Robots-Tag noindex; confirm result → "Terima kasih" only when response.confirmation.id === sent id && status confirmed, else "Konfirmasi ini sudah dijawab." + current status; reject success → thank-you note then reply box; 429 shows server message; buttons disabled in flight.
Task 21: implementer DONE_WITH_CONCERNS 94bba14 (make e2e 74/74)
Task 21: security review → Approved (no Critical/Important). ⚠️ (load-bearing, controller-confirmed risk): Fetch spec serializes Origin as "null" for same-origin non-GET requests whose referrer policy is no-referrer (WebKit/Firefox follow it; Chromium passed) → requester POSTs on iOS Safari could get 403 bad_origin. Ruling: requester page fetches pass referrerPolicy: "same-origin" (still never leaks referrer cross-origin) + add a WebKit Playwright project run for requester.spec to prove it; also verify Cache-Control no-store on a production build (next build && next start). Waiting for UI Designer before the fix round.
Task 21: minor (security): frame-ancestors 'none' / X-Frame-Options DENY on /r; E2E no external origins + empty storage; thread sort by Date.parse + stable key; re-GET after 409; static app-name fallback; double-click E2E; ResultBanner focus edges.
Task 21: UI Designer → not ready for non-technical phone users (Important: textareas 14px → iOS zoom; status pill shows internal English names; pending page lacks intro/7-day deadline/button consequences; read-only/after-reject next-step copy). Minor: muted on accent/10 bubble 4.1:1; invalid-link header empty; empty live region gap; reject button copy; dialogs: awaiting preview content line, cancel dialog "Pemohon akan menerima email…", close-without stacked over awaiting, RequesterSection heading + labels "Sudah sesuai"/"Belum sesuai".
Task 21 fix round 1 scope: Origin/referrerPolicy fix + WebKit E2E for requester.spec + prod-build no-store check; UI I1-I4, M1, M2, M4, M5; dialog copy items; RequesterSection labels; Go: add confirmation.expires_at to requester public view; frame-ancestors 'none' + X-Frame-Options DENY on /r. Keep 🎉 (spec copy is binding).
Task 21: fix round 1 implementer DONE_WITH_CONCERNS (7693d30, d644f73, e43c605). Origin-null not reproducible (fetch cors mode sends real Origin in all 3 engines); referrerPolicy same-origin kept defensively + E2E asserts Origin. Prod headers verified via next build/start. Requested follow-up: webkit project opt-in (E2E_WEBKIT=1 / make e2e-webkit).
Task 21: fix round 1/5 (A,B,C1-C4,D addressed, 0 open; commits 94bba14..0e81c23; make e2e 74/74 + make e2e-webkit 2/2)
Task 21: complete (commits 49cf7a0..0e81c23; Application Security Engineer approved + UI Designer findings resolved)
Task 21: minor (deferred): post-409 read() no AbortSignal; title MutationObserver fights later title changes.
Task 22: dispatched (base 0e81c23, DevOps Automator sonnet).
Task 22: implementer DONE_WITH_CONCERNS d3f49f1 (added api healthcheck subcommand; stripPoolParams for migrator; uploads volume ownership for Fase 2 noted)
Task 22: security review → Needs fixes (Important: backups world-readable (no umask 077); token URLs may leak into Caddy error logs during 502 windows + unbounded docker logs)
Ruling (round 1 adds cheap hardening): Caddy fixed ipv4_address + TRUSTED_PROXIES=/32 and a backend network (api+db only reachable from api/caddy; web cannot reach db); reject placeholder secrets ("ganti-…") at startup/smoke; pre-create /data/uploads owned by 65532 in api image; `{ admin off }`; no-new-privileges + cap_drop ALL on api/web; backup.sh requires absolute BACKUP_DIR; docker log rotation.
Task 22: minor (deferred): image digest pinning; read_only rootfs; web healthcheck + caddy health-gated depends_on; stripPoolParams table test; README restore dotfiles / admin password on CLI / docker group note.
Task 22: fix round 1/5 (7 addressed, 0 open; commits d3f49f1..1ce4969)
Task 22: complete (commits 0e81c23..1ce4969, review clean)
Task 22: minor (deferred): placeholder check skips keyword/value DSN or ?password= forms; db container still boots with placeholder (api refuses); caddy healthcheck.
== All 26 tasks complete. Final whole-branch review next (merge base 2085690). ==
FINAL REVIEW (Code Reviewer opus): With fixes. Both suites green at 1ce4969. Important: (1) raw tokens persist in email_outbox html/text + backups (spec §8.3); (2) private project orphaned via deactivation / deactivated members counted; (3) post-restore stale board when clients' since overtaken + tombstones survive reload; (4) requester reject text lost when round ends meanwhile. Minor: "Item" vs "task" copy; README change-password line; SMTP_FROM not validated; no reactivation (document SQL); DELETE leaves queued requester emails; projects handler uncapped cmid; snapshot ships full descriptions. Triage: should-fix also Task4 record() cancelled ctx, dev Caddy 8780 on all interfaces, BASE_URL normalization.
Waiting for Reality Checker before the single fix wave.
REALITY CHECKER (opus): NEEDS WORK — fine for pilot, not yet full Trello cut-over (B/B+). All measurable §11 criteria PASS with evidence (A→B 90 ms; quick-add 1.17 s; requester confirm live 83 ms; auto-close; import; private; prod stack smoke/restore). Blocking: (1) 1200-card board janky (drag long tasks 120-630 ms, prod build) — no cap on Done; (2) no delete/archive UI; (3) SMTP never real + broken SMTP invisible (invite says "terkirim"); (4) TLS/domain untested; (5) no account-recovery fallback (no CLI reset, README wrong); (6) import silently drops checklists/attachments.
Ruling (final fix wave scope, one implementer): Code-review Important 1-4 + minors (task copy, single requester_required message, README password line, SMTP_FROM validation, DELETE cancels queued requester emails, projects cmid cap, mail record() WithoutCancel, dev Caddy 127.0.0.1, BASE_URL normalize, reactivate path) + Reality items that are code: Done/Dibatalkan columns render latest 50 with "Tampilkan N lainnya" (re-measure drag on 1200 cards prod build), delete action in item panel, CLI `admin reset-password` + `admin reactivate`, invite success copy no longer claims delivery, wizard states checklists/attachments are not imported, README go-live checklist. Deferred (product calls for user): email-notification defaults; board filter/search; role change UI; real SMTP/domain/VPS steps (ops, user's).
Final fix wave: dispatched (base 1ce4969, Backend Architect opus — full-stack list).
Final fix wave: implementer DONE_WITH_CONCERNS (1ce4969..b682d05, 15 commits; make e2e 78/78; R1: drag long tasks max 64 ms, quick-add 76-135 ms, load 0.23 s). Migration 0006 added.
Final fix wave re-review (opus): all findings addressed, no new Critical/Important. Suites green (test-api 21 pkgs, web 1112).
Parked — R1 dropped card can vanish from a capped Done column until server confirm (optimistic patch doesn't bump updated_at) — Ruling: real, Minor, deferred to first follow-up (one-line fix: set updated_at in optimistic patch) — cost: a card briefly disappears (≤1 round trip) when dropped into a >50-card Done column.
Parked — A4 keptText can wrongly say a delivered reject wasn't sent after a later 409 re-read — Ruling: real, Minor, follow-up — cost: confusing message in a rare multi-round sequence.
Parked — failed outbox rows keep raw tokens indefinitely; pre-0006 backups contain tokens — Ruling: follow-up retention for failed rows + README note to rotate old dumps — cost: tokens in DB/backups for failed emails (mostly expired/revoked).
Finishing: full go test -count=1 exposed flaky TestCreateUserHandleRaceRetries (real bug: concurrent same-name CreateUser exhausted 5 retries → 500). Fixed af5708e (2 readable attempts then base_+4 random base36, max 8; test n=16, 20/20 -race). Code Reviewer: Approved (minor: no test pins readable budi_santoso/budi_santoso2 path).
Post-finish: 6815512 fix(board): wider columns and full-height board with per-column scroll — committed after the last ledger entry; no Code Reviewer/UI Designer review is recorded for it. Ruling (2026-12-11, VM): its UI area (Board.tsx layout, viewport-height board) is reworked by Fase 1.1 (reconnect banner placement, filter bar), so it is reviewed as part of Fase 1.1's board tasks instead of a separate review now — cost if wrong: a layout regression from 6815512 surfaces one phase later.
Deploy (2026-12-11, VM, owner request): behind-host-nginx variant ab1d9c0, ec04d9b + fix round 2f7ded2, d55c768 (DevOps Automator; Application Security Engineer review: IP chain/Caddy parity/compose override verified, I1 README compose commands + M1/M2/M4/M5 fixed). Live at https://pm.revdonz.dev from detached worktree ~/doni/pm-app-deploy @ec04d9b.
== Fase 1 closed. Continued in docs/superpowers/plans/roadmap.md (Fase 1.1 → 2 → 3). ==
