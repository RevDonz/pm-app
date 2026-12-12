# Fase 3 pre-flight conflict scan (3a, 3b, 3c)

Branch `feat/fase-3` @ `daf8593` (Fase 2 code). Spec `docs/superpowers/specs/2026-12-12-fase-3-design.md` rev `16b02ed` is binding; the plans argue for it.
Method: `superpowers:subagent-driven-development/references/preflight.md`. Every plan was read in full, and the claims marked "code:" below were checked against the worktree.
Status column: **OK** = no conflict. **F-n** = finding, ruled in that plan's "Findings and rulings" section. **X-n** = cross-plan finding, ruled in the cross-plan section.

Code facts the rulings rely on:
- `api/internal/db/db.go` `MigrateFS` checks only whether the DB is *ahead* of the source (`dbAheadOfSource`), then calls `m.Up()`. If a lower-numbered file appears after the DB has passed it, `Up` returns `ErrNoChange` and the file is **skipped silently**.
- `testutil.NewTestDB` migrates a fresh `test_*` DB on every call, so tests are unaffected by gaps.
- `Makefile`: `e2e: e2e-reset`. The reset runs `DROP DATABASE pm_e2e WITH (FORCE)` **before** the port-8781 check, and there is no host lock anywhere in the repo. `perf-board.sh` drops its own `pm_perf_board`.
- The dev Caddy `pm-app-dev-caddy-1` bind-mounts `/home/probersama/doni/pm-app/deploy/Caddyfile.dev`, which is the main checkout (branch `feat/fase-1-1`). It runs with `admin off`, so a change needs a restart.
- A running stack, compose project `pm-app` (working dir `/home/probersama/doni/pm-app-deploy`), holds network `pm-app_frontend` = `172.30.80.0/24`, the same subnet that `compose.prod.yml` pins. Its `pm-app_backend` is the unpinned `172.28.0.0/16`.
- `projects.CanView(ctx, q, userID, projectID)` takes a bare id. `views.canView(ctx, q, projectID, userID)` does too. `auth.(*Sessions).RevokeAllForUser(ctx, tx, userID)` has no reason argument. Callers: `members/users.go:64`, `reset.go:130`, `admin.go:58`.
- `jobs.DefaultJobs`: the doc comment says the attachment sweep is "last in the list" and new jobs are appended because tests address jobs by index.
- `notify/notify_test.go:194` runs `UPDATE users SET … email_notifications=false`. `cycles/export_test.go` does not exist.
- Existing chords are `g b,l,c,m,t,a,i`. The new `g s,k,j,r,h` do not collide.
- Existing README convention: `## Update ke Fase 2` › `### Rollback dari Fase 2`.

---

## Plan 3a (17 tasks)

### 3a: task pairs that share a file or an interface

| A | B | A produces | B consumes / shares | Found |
|---|---|---|---|---|
| T1 | T5 | `fase3_migration_test.go` with the 0024–0025 blocks | adds the 0026 block | OK (also X-2) |
| T1 | T7 | `views/service.go` `Layouts`/`checkLayout` | `views/service.go` `SpecForUse` | OK, separate functions (3c T3 also edits this file: X-8) |
| T1 | T4 | `statuses.CategoryLabel` unified list | web `CATEGORY_LABEL` must match | OK |
| T1 | T8 | 0025 accepts 5 layouts | `layouts.spec.ts` saves layout views (lane W merges `feat/fase-3` ⊇ T1 first) | OK |
| T2 | T5 | `search.SeedFase3` Overview+Heavy | analytics bench | OK |
| T2 | T16 | `-preset fase3-board`; `CheckSeedTarget` accepts `pm_perf_*` | `layouts.perf.spec.ts` via `perf-board.sh` | OK |
| T2 | T5, T16 | `Makefile` `seed-fase3` | `bench-analytics` (T5), `perf-board LAYOUT=` (T16) | OK, separate targets |
| T5 | T7 | `analytics/handlers.go`, `analytics.sql`, `bench_test.go`, `Range`/`Buckets`/limiter/timeout | extends all of them | OK |
| T5 | T7 | G11 "Selesai" rule in SQL (overview) | the same rule in Go `Compute` (per project) | F-8 |
| T6 | T7 | `cycles.LoadVelocity(ctx,q,projectID,now,cache *ProgressCache)` | the analytics handler needs a `ProgressCache` instance; `NewHandlers(pool, sessions)` has none | OK; T7 adds a `ProgressCache` field (not shared with the cycles handlers) |
| T5/T7 | T15 | §5.5 JSON (`TestAnalyticsResponseShape`) | `ProjectAnalytics`/`OverviewAnalytics` types | OK |
| T3 | T17 | `csp.spec.ts`, `helpers.collectCspViolations` | extends them | OK |
| T4 | T8–T15 | `LoadFailed`/`EmptyState`/`Skeleton`/`CATEGORY_TOKEN`/`HatchPattern` | every layout | OK |
| T4 | T8–T14 | `p/[key]/page.tsx` | the same file | OK (lane W is serial) |
| T8 | T9, T11, T13 | `layouts.ts` `ENABLED_LAYOUTS` | each task enables its own layout | OK (R15) |
| T8 | T10, T12, T14 | `useItemPatcher`/`saveItemPatch` | cell, calendar and bar edits | OK |
| T8 | T9 | `PhoneFilterBar more` (in `FilterSheet.tsx`, verified) | "Kolom…" | OK |
| T8 | T15 | `FilterBar`/`FilterSheet` props, `shortcuts.ts`, `commands.ts`, `PaletteProvider.tsx`, `ShortcutsHelp.tsx` | `hideIntake`, `g r`, "Ke Analitik" | OK, serial |
| T9 | T10, T16 | `SheetView.tsx`, `sheet.spec.ts` | the editor (T10) and the `pm:layout-ready` mark (T16) | OK |
| T11 | T12, T16 | `calendar.ts`, `CalendarView.tsx` and the rest of the calendar component set | drag/tray (T12) and the mark (T16) | OK |
| T13 | T14, T16 | `gantt.ts`, `GanttView`, `GanttBar`, `UnscheduledSection`, `gantt.spec.ts` | drag and keyboard (T14), the mark (T16) | OK |
| T9, T14 | T8, T15 | `ShortcutsHelp.tsx` groups "Tabel" and "Gantt" | the Navigasi group | OK, union |
| T16 | T17 | `layouts.perf.spec.ts`, `ProjectSync` mark | the T17 sweep | OK |

### 3a: does each task agree with itself?

| Task | Tests vs code / files created vs touched | Found |
|---|---|---|
| T1 | Dropping the column (0024) breaks `notify/notify_test.go:194`, which writes `email_notifications`, but that file is not in T1's Files list | **F-1** |
| T2 | Scale 0.05 → 500 items / 3 000 history rows, consistent with 10k/60k. CLI and test agree. | OK |
| T3 | Files match the tests. Step 4 runs the full `make e2e`. | F-5 (host E2E) |
| T4 | Files cover every test listed | OK |
| T5 | Files match. Date maths checked: default `from` is 2026-09-14; 366 days is accepted. The bench order (implement first, then measure, then write 0026) is coherent. | OK |
| T6 | Tests use "cache size via export_test", but `cycles/export_test.go` does not exist and is not in Files | **F-2** |
| T7 | Files match. The overdue test at 17:00Z and 16:59Z is consistent with WIB. | OK |
| T8 | Test expects "1440: five links", but R15 says `ENABLED_LAYOUTS = board, list`. `src/lib/views.test.ts` is run and asserted but is not in Files. | **F-3**, **F-4** |
| T9 | Consistent | OK |
| T10 | Consistent | OK |
| T11 | Consistent (2026-12-31T18:30Z → January 2027) | OK |
| T12 | Consistent (`moveDuePatch` cases match G6 and R19) | OK |
| T13 | Geometry checked (day zoom: x 224, w 256). `workdaysAfter('2026-12-11',4)` = 17 Dec (11 Dec is a Friday). | OK |
| T14 | "Jadwalkan" 11–17 Des is consistent with T13 | OK |
| T15 | Consistent. The `ProjectTabs` 6-pill test becomes 7 at the 3b merge. | X-13 |
| T16 | Touches only files created in T9, T11 and T13 | OK |
| T17 | Test-only, no product code | OK |

### 3a: Global Constraints and mandated defects

| # | Plan text | Problem | Ruling (spec wins) |
|---|---|---|---|
| F-1 | T1 Files | `notify/notify_test.go` writes the dropped column, so `make test-api` goes red | Add `api/internal/notify/notify_test.go` to T1's Modify list. The fixture sets only `email_notify_kinds='{}'`. |
| F-2 | T6 test | export hook missing | T6 creates `api/internal/cycles/export_test.go`. |
| F-3 | T8 test vs R15 | five links vs two enabled layouts | `LayoutSwitcher.test` renders with `enabled={LAYOUTS}`. A page-level assertion shows only `ENABLED_LAYOUTS`. |
| F-4 | T8 Files | `views.test.ts` missing | Add it to Modify. |
| F-5 | Lanes and GC: "take the shared E2E lock" | No lock exists, and `e2e-reset` drops `pm_e2e` WITH FORCE before the port check, so a second lane would kill a running suite | One host-wide mutex held by the controller (e.g. `flock /tmp/pm-app-e2e.lock make e2e …`) for `make e2e`, `make perf-board`, `make e2e-collab-recheck`, in every lane of 3a, 3b and 3c. Applies from 3a T3 on. |
| F-6 | R2 | 3b and 3c do not extend the test as R2 states | X-2 |
| F-7 | R29 | README heading levels | X-3 |
| F-8 | T5 + T7 | G11 is implemented twice (SQL and Go). A reviewer may flag it as duplicated logic. | Accepted by design (one query for the overview; Go for per-project filters). Parity is pinned by `TestAnalyticsParityWithOverview` and `TestComputeDoneDefinitions`. Reviewers must not ask for unification. |
| F-9 | R12 vs §5.0.7 | Spec `connect-src 'self' wss://{DOMAIN}`; plan derives `ws[s]://{Host}` | Accepted. Behind Caddy or nginx (`Host $host`) Host equals DOMAIN; dev needs `ws://`. `csp.spec.ts` and the Reality Checker on a production build prove it. |

---

## Plan 3b (27 tasks)

### 3b: task pairs that share a file or an interface

| A | B | A produces | B consumes / shares | Found |
|---|---|---|---|---|
| T1 | T2 | `notifications.item_id` nullable, `page_id`, target CHECK | queries and DTO | OK |
| T1 | T3, T4, T6, T7, T11 | `pages`, `page_revisions`, `page_mention_log`, `collab_grants` | `pages.sql` grows task by task | OK |
| T2 | T8 | `KindPageMentioned`, `EmailPreferenceKind`, `NotificationData.Subject` | `CreatePage` | OK |
| T2 | T19, T24 | notification JSON `target`/`page_id`/`page_title` | web types, `groupByTarget` | OK |
| T3 | T4, T6 | `pages/handlers.go` `Mount`, `errors.go` | add routes | OK |
| T3 | T9 | `events.MultiPublisher` | `{hub, notifier}` | OK |
| T3 | T19 | protocol 4, `snapshot.pages`, `page.*` | `ProjectSync` | OK (one merge, P1/P2) |
| T4 | T8 | `jobs/prune.go` registry lists `0x706d_0006` and `0x706d_0016` | T8 "adds 0016 if T4 did not" | F-6 (no-op) |
| T4 | T9 | grants deleted in the delete transaction; `page.deleted` event | evict push | OK |
| T5 | T7 | `NormalizePageDoc`, `PlainTextWith`, `TruncateUTF8` | store | OK |
| T6 | T7, T8 | `server/internal.go`, `RequireBearer`, grants | store route; `Mentions` wiring | OK |
| T6 | T9 | `config.go` collab vars; `auth/session.go` `SessionID` | `COLLAB_NOTIFY`; `Revoke`/`RevokeAllForUser` delete grants | OK (3c also: X-7) |
| T6 | T14, T17 | `testdata/collab-token-vector.json` (P7) | collab `verifyToken`, contract test | OK |
| T7 | T8 | `MentionFunc`/`MentionContext` | `NewMentionNotifier` | OK |
| T7 | T13 | exported `Store` | seed | OK |
| T7 | T15 | `/internal/collab/store` JSON, 409 `state_b64` (P6) | `HttpApiClient`, `StoreOutcome` | OK |
| T6 | T16 | `check` shape | `Rechecker` batches of 500 | OK |
| T9 | T16 | Go → collab `/internal/recheck {project_id}`, `/disconnect {user_id\|session_id}`, `/evict {page_id, actor_user_id}` | collab internal server | OK, bodies match |
| T10 | T24 | `/api/search` `pages[]` | palette group | OK |
| T11 | T20 | presence `page_id` | `setPagePresence`, presence stack | OK |
| T14 | T15, T16 | `server.ts`, `index.ts`, `api.ts` | serial lane Y | OK |
| T13, T17, T26 | – | `Makefile` (`bench-pages`; `collab`, `test-collab`, `api`, `E2E_API_ENV`, `e2e`; `e2e-collab-recheck`) | – | OK, union (X-15) |
| T17 | T18 | `Caddyfile.dev` `/collab*` | prod Caddy, nginx | F-1 (dev Caddy not effective) |
| T17 | T25, T26, T27 | `killCollab`, `waitForNewCollab`, `yclient.ts`, `helpers.ts` | E2E | OK |
| T19 | T20–T24 | `PageMeta`, `SyncState.pages`, `fase3` | UI | OK |
| T20 | T22, T23 | `lib/pages.ts`, `PagesShell`, `PageRowMenu` | editor, trash | OK |
| T21 | T22, T23 | `pageExtensions`, `PageContent`, `chipFor`/`bannerFor`/`closeAction` | editor, history | OK |
| T22 | T23 | `PageEditor` menu (Riwayat, Hapus) | wiring | OK |

### 3b: does each task agree with itself?

| Task | Check | Found |
|---|---|---|
| T1 | Tests match the SQL. Creates its own `pages_migration_test.go` (see X-2). | F-4 |
| T2–T7 | Consistent | OK |
| T8 | Optional `prune.go` edit that T4 already made | F-6 |
| T9–T11 | Consistent | OK |
| T12 | Test-only, "Expect PASS" (no red phase by design) | F-8 |
| T13 | Step 2 runs the tests before Step 3 implements them, yet says "expect PASS after implementation". `-pages 200` "into the seeded project" names no project. | **F-5**, **F-7** |
| T14–T16 | Consistent | OK |
| T17 | Edits `deploy/Caddyfile.dev` in the lane worktree; the shared dev Caddy reads the main checkout's file and needs a restart, so `collab-contract.spec.ts` (`ws://localhost:8780/collab`) cannot pass | **F-1** |
| T18 | Step 3 runs `-p pm-app-prodtest -f compose.prod.yml up`, which pins `172.30.80.0/24`, already held by the running `pm-app` stack. Pinning `backend` changes an existing network's IPAM. | **F-2** |
| T19–T27 | Consistent | OK |

### 3b: Global Constraints and mandated defects

| # | Plan text | Problem | Ruling |
|---|---|---|---|
| F-1 | T17 | The dev Caddy route never reaches the running container | Before T17 is dispatched, the controller asks the user to (a) add `handle /collab* { reverse_proxy 127.0.0.1:8783 }` to `/home/probersama/doni/pm-app/deploy/Caddyfile.dev` and restart `pm-app-dev-caddy-1` (the owner's own dev container; the route is inert without collab). The alternative is (b) a lane-local Caddy in `make e2e`. The implementer never touches the main checkout. |
| F-2 | T18 | The prodtest rehearsal collides with the live `pm-app` stack (shared VM; not ours to stop) | Owner decision before T18. Default: T18 runs `config -q`, `bash -n` and unit checks only; the full rehearsal is moved to the 3b Reality Checker, with explicit permission and a time window. README must say that pinning `backend` may need `$DC down` before `up` (T18 verifies this on the compose version in use). |
| F-3 | P3 | Requires migrations 0024–0026 in `feat/fase-3`. 0026 is 3a T5 (analytics), not spec block A. | Hard prerequisite for T19: 3a T1, T3, T4 merged. 0026 is soft before T19. It is still hard before the single 3b merge (X-1). |
| F-4 | T1 vs 3a R2 / spec §5.0.2 | Separate `TestPagesMigrationOnLiveData` | Keep it; the lane cannot wait for 3a's file. The 0027 rows (page notifications) are also added to the single `TestFase3MigrationsOnLiveData` at 3c T24 (X-2). |
| F-5 | T13 step order | Contradicts TDD | Step 2 expects FAIL (undefined `Seed`), Step 4 expects PASS. |
| F-6 | T8 | Redundant edit | Edit `prune.go` only if T4 left 0016 out. Otherwise no edit. |
| F-7 | T13 `-pages N` | Target project ambiguous | `-pages N` seeds into the project named by `-project-key`, which must exist or be created in the same run. |
| F-8 | T12 | A reviewer rubric may flag "no failing run" | Accepted: it is a characterization matrix. Any failure is fixed in the owning package and named in the commit body. |
| F-9 | P26 | `## Rollback dari Fase 3` breaks the README convention | X-3 |

---

## Plan 3c (26 tasks)

### 3c: task pairs that share a file or an interface

| A | B | A produces | B consumes / shares | Found |
|---|---|---|---|---|
| T1 | T2 | `apitokens.Store.LookupToken`, `auth.TokenGrant`, `testutil.InsertAPIToken` | `Principal`, tests | OK (F-7 import cycle) |
| T1 | T3 | `pm_principal_project_ids`, `dbq/principal_plan_test.go` | queries, extra plan tests | OK |
| T2 | T3 | `ErrTokenProjectForbidden`, `DoToken`; `realtime/handler.go` (Bearer → 401) | `access.Check`; `handler.go:273` `CanView` | OK, serial |
| T1, T4, T5 | – | `auth/session.go`: `User.Token` (T1), `ActorLabel` (T4), `RevokeAllForUser(…, reason)` (T5) | – | OK, serial (3b also: X-7) |
| T2 | T5, T11, T14, T16, T18 | `server.go` (Principal, policy, `Deps.Tokens`) | mounts and `Deps` fields | OK, union |
| T2 | T12, T18 | `server.TokenRoutes` | adds the pages/analytics rows and `openapi.json` | OK, serial |
| T3 | T12 | `tokenPackages` scanner | `+ pages, analytics` | F-4, F-5 |
| T3 | T14, T16 | `access.CanView`; `RequireAdminProject` with the principal | webhook permissions, `owner_lost` | OK |
| T5 | T17 | `prune.go` key comment block (0007–0009, 0015); `after-restore` lists tokens | `webhook-housekeeping`; `AfterRestore` runs before the token listing | OK, but "appended" (F-3) |
| T6 | T14, T16 | `Guard.ValidateURL`/`Post`, `config.WebhookAllow`/`WebhookTestLoopback` | create/PATCH, worker | OK |
| T7 | T11 | `InsertInput{CreatedAt, ResolvedAt, ImportSource, ImportRef}`, `ImportedRefs`, `ArchiveImported` | `csvimport.Run` | OK |
| T8 | T9, T10, T11 | `csvx.Table`, `csvimport.File` (`model.go`) | parsers, runner | OK |
| T9 | T11 | `csvimport.ErrTooManyComments`, "declared in `model.go` by this task" | 422 mapping | **F-10** (T9 Files omit `model.go`) |
| T13 | T15 | `Event.ActorKind`/`ActorVia` | `PublicActor` | OK |
| T13 | T2 | edits `auth/principal.go` (`WithActorVia`) | file created by T2 | OK (L lane starts after P merged) |
| T14 | T15, T16 | `EventTypesV1`, `handlers.go`, `Notifier` | `Build` skip rules; ping route | OK |
| T15 | T16 | `Build`, `Sign`, `DeliveryID` | worker | OK |
| T16 | T17 | `worker.go` | gap step | OK |
| T18 | T19, T23 | `openapi.yaml`/`.json`, `openapi_contract_test.go` | contract suite, docs page | OK |
| T20 | T21 | `RevealSecret` (confirmation body is a prop) | webhook secrets | OK |
| T21 | T22 | `p/[key]/settings/page.tsx` | Impor section | OK, serial |
| T9, T10 | T22 | fixtures | copied into `web/e2e/fixtures` | OK |
| T12 | T24 | principal in pages/analytics | access matrix | OK |
| T26 | 3b T18 | README "Restore", `compose.prod.yml`, `.env.example` | – | X-3, X-17 |

### 3c: does each task agree with itself?

| Task | Check | Found |
|---|---|---|
| T1 | Tests match. `testutil/tokens.go` must not import `apitokens` (`apitokens` in-package tests import `testutil`). | F-7 |
| T2 | Public route paths exist (`/auth/login`, `/auth/password-reset`, `/invites/{token}`, `/items/lookup`, `/projects/{id}/archived`, `/projects/{id}/progress`, `/healthz`) | OK |
| T3 | Consistent inside 3c; cross-plan effects in F-4 and F-6 | OK |
| T4 | Consistent | OK |
| T5 | `TestTokenExpiryIsEndOfWIBDay` maths checked (2027-01-12T17:00Z). Jobs "appended". | F-3 |
| T6–T8 | Consistent | OK |
| T9 | Declares `ErrTooManyComments` in `model.go` but does not list it | **F-10** |
| T10–T16 | Consistent | OK |
| T17 | Jobs "appended" | F-3 |
| T18–T23 | Consistent | OK |
| T24 | Creates or extends `fase3_migrations_test.go`; 3a uses `fase3_migration_test.go` | **F-2** |
| T25, T26 | Consistent | OK |

### 3c: Global Constraints and mandated defects

| # | Plan text | Problem | Ruling |
|---|---|---|---|
| F-1 | "merge order of the now lanes: E, P, M (any order is safe…)" | Not safe under G64. M (0030) always lands before L (0029), because L cannot start before 3b merges. P (0028) would usually land before 3b (0027). | X-1 |
| F-2 | T24 file name | Two files would declare `TestFase3MigrationsOnLiveData` and break the compile | Use 3a's `api/internal/db/fase3_migration_test.go`. |
| F-3 | T5, T17 "appended to DefaultJobs" | Contradicts 3b P22 and the code comment (the sweep stays last, and tests index jobs) | X-4 |
| F-4 | T3 scanner includes `search` | When 3b's `search/pages.go` (with `pm_visible_project_ids`) shares a branch with T3, `TestNoDirectVisibilityCallsInTokenPackages` is red until T12 | The page-search swap from T12 goes into the same merge that joins 3b and lane P (X-1 puts T12 straight after the P merge). `feat/fase-3` is never left red. |
| F-5 | T12 adds `pages` to `tokenPackages` | 3b's internal `check`/`load`/`store` re-check (user, session) triples without a request principal, so their visibility queries would be flagged | T12 allowlists those queries, like `FilterProjectViewers`, with the reason "grant re-check, not a request principal". |
| F-6 | T3 `projects.CanView` and `views.canView` → `auth.User` | Breaks the compile of 3a T7 `SpecForUse` and of any 3b call (T6 `check`, T11 presence) at merge | Whoever merges second fixes the call sites in the merge commit, using `auth.User{ID: id}` where no request principal exists (as T3 does for realtime). |
| F-7 | T1 `testutil.InsertAPIToken` | Import-cycle risk | It uses the `token` package plus SQL (`sha256(convert_to(password_hash,'UTF8'))`) only. |
| F-8 | T2 `Sessions.WithTokenPolicy` | Reaches only handlers built on the `sessions` instance from `server.New` | It mutates that instance before any `Mount`. 3a T5 `analytics.NewHandlers` and 3b T3 `pages.NewHandlers` must receive it, never `auth.NewSessions(pool)`. T12's `TestTokenReadsPagesAndAnalytics` proves it. |
| F-9 | GC Process: `pm_e2e` treated as persistent; "never `make e2e`" in lanes | Differs from 3a and 3b, which run `make e2e` in lanes | `pm_e2e` is ephemeral (`e2e: e2e-reset`). The G64 "persistent DB" means `pm`. 3c lanes keep their stricter rule; all E2E runs go through the host mutex (3a F-5). |
| F-10 | T9 Files | `model.go` missing | Add `api/internal/importer/csvimport/model.go` to T9's Modify list. |

---

## Cross-plan table

"Lands first" follows the lane rules (spec §9, G64) as amended by X-1.

| # | Touched item | 3a | 3b | 3c | Lands first | Risk / finding | Ruling |
|---|---|---|---|---|---|---|---|
| X-1 | Migrations 0024–0030 and merge order | 0024, 0025 (T1, checkpoint 1); 0026 (T5, checkpoint 2) | 0027 (T1; lands with the single 3b merge, late) | 0028 (P T1), 0029 (L T13, after 3b), 0030 (M T7, "any order") | As written: 0024/25, then 0028 and/or 0030, then 0026, 0027, 0029 | **High.** `MigrateFS` silently skips a lower number once the DB has passed it. If `pm` is migrated while `feat/fase-3` has a gap: without 0029, `Emit` writes `actor_kind` and **every mutation fails**; without 0027 there are no `pages`. Test DBs are unaffected. `pm_e2e`/`pm_perf_board` are dropped on every run (safe once runs are serialized). A lane worktree whose source max is below the DB's version only warns ("ahead") and runs on a foreign schema. | Merge into `feat/fase-3` in **number order**: 3a checkpoint 1 (0024/25) → 3a checkpoint 2 (0026) → 3b (0027) → 3c P (0028), immediately followed by T12 → 3c L (0029) → 3c M (0030). Lane E merges any time. Lanes P and M may finish early and **wait**; nothing consumes P before 3b merges, or M before T22. Fallback if the order is ever broken: no Reality Checker run and no `pm` migration on a gapped `feat/fase-3`; after each gap-filling merge, drop and re-create `pm` (already in G64) and run `make e2e-reset`. |
| X-2 | `TestFase3MigrationsOnLiveData` | creates `db/fase3_migration_test.go` (T1), extends it (T5) | separate `pages_migration_test.go` (T1) | T24 "`fase3_migrations_test.go`" | 3a | **Medium.** Duplicate test function if both names exist. | One file, `api/internal/db/fase3_migration_test.go`. 3c T24 adds the 0027 (page notification) and 0028–0030 rows. 3b keeps its lane test. |
| X-3 | `deploy/README.md` | R29: `## Update ke Fase 3` + `### Rollback dari Fase 3` (T1) | P26: `## Rollback dari Fase 3` › `### collab`; `## Restore` addition (T18) | T26: subsections plus `## Restore` | 3a | **Medium.** Heading levels differ, giving a merge conflict and a broken structure. | Follow the Fase 2 convention: `## Update ke Fase 3` › `### 3a: tampilan dan analitik`, `### Halaman dan collab`, `### Token API`, `### Webhook`, `### Impor Jira/Linear`, then `### Rollback dari Fase 3` › `#### 3a`, `#### collab`, `#### Token API dan webhook`. `## Restore` gets both additions. Keep every part. |
| X-4 | `api/internal/jobs/prune.go` `DefaultJobs` | – | T4 `page-housekeeping` (0006) inserted before the sweep; T8 comment for 0016 | T5 `token-housekeeping` (0009), T17 `webhook-housekeeping` (0008) "appended"; comments for 0007 and 0015 | 3b | **Medium.** 3b's `TestDefaultJobsOrderKeepsIndexes` asserts the sweep is last. | Every Fase 3 job goes **after the existing jobs and before the optional attachment sweep**, in landing order. Union of the key comment block (0006–0009, 0015, 0016). |
| X-5 | `api/internal/server/server.go` (routes, root middleware, `Deps`) | T5 mounts analytics | T3 pages mount, `Loaders.Pages`; T6 `Deps.Collab` | T2 `auth.Principal` replaces `httpx.RequireOrigin` (line 145), policy, `NoToken` on `/healthz`; T5, T11, T14, T16, T18 mounts and `Deps` | 3a → 3b → 3c | Medium (textual) | Keep every `Mount` and `Deps` field. `Principal` replaces `RequireOrigin` exactly once. The 3b internal router stays off the public router. |
| X-6 | `api/cmd/api/main.go` | – | T6 internal listener; T9 `MultiPublisher{hub, notifier}`, `Fanout`, notifier worker, shutdown order | T2 usage goroutine; T5 `after-restore`; T14 webhook notifier into `MultiPublisher`; T16 worker; T17 housekeeping | 3b (L needs 3b) | Medium | Union. One shutdown order: public and internal `Shutdown` → `hub.Shutdown` → `stopDispatch` → `stopWork` (workers incl. collab notifier, usage, webhook worker) → `workers.Wait` → `pool.Close`. |
| X-7 | `auth/session.go`, `auth/middleware.go`, `members/{users,reset,admin}.go` | – | T6 `User.SessionID` set in `RequireUser`; T9 `Revoke`/`RevokeAllForUser` delete grants, `Fanout` | T1 `User.Token`; T2 policy branch in `RequireUser`; T4 `ActorLabel`; T5 `RevokeAllForUser(ctx, tx, userID, reason)`, `Reactivate` | 3b (with X-1 order) | **Medium.** The same lines in three files conflict, and the signature changes. | Final signature `RevokeAllForUser(ctx, tx, userID, reason string)`, deleting sessions, grants and tokens. `SessionID` is set only on the cookie path; token principals have `uuid.Nil` (3b P8: `collab-token` → 401, which the 3c table already denies with 403). Whoever merges second resolves it. |
| X-8 | Visibility interface: the principal middleware against 3a/3b handlers | T5 overview SQL uses `pm_visible_project_ids`; T7 `projects.Require` + `views.SpecForUse` (uses `views.canView(userID)`) | T3/T4 writes go through `mutation.RequireWrite` and `projects.Require` (principal-aware for free); T6 `check` (session-less); T10 page search SQL uses `pm_visible_project_ids`; T11 presence | T3 changes the `CanView`/`canView` signatures and adds the scanner; T12 swaps 3a's overview and 3b's page search to `pm_principal_project_ids` and adds the token rows | 3a, 3b, then 3c P + T12 | **High** (compile break plus a red scanner) | See 3c F-4, F-5, F-6 and F-8. Until T12 lands, tokens on 3a/3b routes get 403 `token_not_allowed`, which is safe. The analytics limiter stays per user (G84), as 3a already does. |
| X-9 | `api/internal/events/{types.go,emit.go,multi.go}`, `queries/events.sql` | – | T3 `ProtocolVersion = 4`, `page.*`, `multi.go` | T13 `ActorKind`/`ActorVia` (`json:"-"`), `Emit`/`LoadSince`; T17 `Prune` | 3b | Low | Union. One `ProtocolVersion = 4`. |
| X-10 | Protocol version | stays 3 (T16 marks only) | api T3 → 4, web T19 → 4, **one** merge (P1); no E2E in lane P between them except API-only T17 (P2) | unchanged | 3b | Low. G64 is satisfied by the single merge. | When 3a lane W merges `feat/fase-3` after 3b lands, both sides are 4 (no window). |
| X-11 | Realtime events and presence frames | none | `page.created`/`updated`/`deleted`/`restored`; presence `page_id` (T11) | frames unchanged (`ActorKind` `json:"-"`); webhooks map `page.*` and skip content-only `page.updated` (T15) | 3b | Low | Consistent. |
| X-12 | `web/src/lib/sync/ProjectSync.ts` | T16 `performance.mark("pm:snapshot")` | T19 pages/`fase3` + frozen `legacy/ProjectSyncV3.ts` (copy taken at the merge base) | – | either | Low | Keep both. The frozen copy is never edited, even if T16 lands later. |
| X-13 | `web/src/components/project/ProjectTabs.tsx` (+ test) | T15: Analitik, 6 placeholder pills | T20: Halaman before Analitik, 7 pills, hidden when `fase3` is false | – | either | Medium (test conflict) | Final order (G87): Task · Siklus · Modul · Intake · Halaman · Analitik · Arsip; 7 pills; Halaman hidden when `fase3` is false. The second merger updates the test. |
| X-14 | `shortcuts.ts`, `palette/commands.ts`, `PaletteProvider.tsx`, `ShortcutsHelp.tsx` | `g s`, `g k`, `g j`, `g r` + groups (T8–T15) | `g h`, "Halaman" group (T24) | "Dokumentasi API" (T23) | 3a/3b, then 3c | Low (no chord collision; verified) | Union; overlay order per §5.1. |
| X-15 | `Makefile` | `seed-fase3`, `bench-analytics`, `perf-board LAYOUT=` | `bench-pages`, `collab`, `test-collab`, `api`/`E2E_API_ENV` collab vars, `e2e` starts collab (ports 8783/8784/8790), `e2e-collab-recheck` | `E2E_API_ENV += WEBHOOK_TEST_LOOPBACK=1` (T21), `secret-scan` | 3a, 3b, 3c | Medium | Union of targets and env. After 3b lands, every `make e2e` (3a lane W after a merge, 3c web) builds collab. |
| X-16 | Dev Caddy `:8780` (`deploy/Caddyfile.dev`) | – | T17 `/collab*` | relies on it for web E2E after 3b | 3b | **High** for 3b T17+ | 3b F-1. |
| X-17 | `compose.prod.yml`, `.env.example`, prod Caddyfiles, subnets | – | T18 collab service, networks `collab` 172.30.81.0/24, `collab_edge` 172.30.82.0/24, `backend` pinned 172.30.83.0/24, `/collab*` | T6 floors hard-code `172.30.80–83.0/24`, `172.30.81.2:8790`, `172.30.81.3:1235`; T26 `WEBHOOK_ALLOW_HOSTS` | 3b (E may merge earlier: constants only) | Medium | Values agree. The prodtest collision is 3b F-2. |
| X-18 | `api/internal/config/config.go` | – | T6 collab vars; T9 `COLLAB_NOTIFY=off` (only on a localhost `BASE_URL`) | T6 `WEBHOOK_ALLOW_HOSTS`, `WEBHOOK_TEST_LOOPBACK` (only on a localhost `BASE_URL`) | 3c E or 3b | Medium (rubric: duplicated predicate) | Union. The second to merge reuses one unexported `localBaseURL(cfg)` helper instead of a second copy. |
| X-19 | `api/internal/search/*` | T2 `seed_fase3.go`, `seed.go` `CheckSeedTarget` | T10 `pages.go`, `handlers.go` (`Pages`); T13 uses `CheckSeedTarget` | T3 `query.go`, `lookup.go`, `handlers.go` (principal); T12 page-search swap | 3a, 3b, 3c | Medium | Union; 3c F-4. |
| X-20 | `api/cmd/seedsearch/main.go` | `-preset` (T2) | `-pages` (T13) | – | 3a | Low | Keep both flags (3b F-7). |
| X-21 | `api/internal/views/service.go` | T1 `Layouts`, T7 `SpecForUse` | – | T3 `canView(auth.User)` | 3a | Medium | 3c F-6. |
| X-22 | `queries/items.sql`, `items/service.go`, `items/dto.go` | T7 `ListAnalyticsItems`, `LoadProjectForAnalytics` | – | T7 `InsertItem` import columns, `InsertInput` fields | 3a | Low | Union; then `make sqlc`. |
| X-23 | `notify/*` (`service.go`, `notify_test.go`, `notify.sql`) | T1 must edit `notify_test.go` (3a F-1) | T2, T8 | – | 3a | Low | Union. |
| X-24 | `projects/visibility_test.go`, `dbq` plan tests | – | T2 (page notifications) | T1 (principal fn) | either | Low | Union. |
| X-25 | `api/internal/realtime/handler.go` | – | T11 presence `page_id` | T2 Bearer → 401; T3 `CanView` principal | 3b | Low | Union. |
| X-26 | `web/src/lib/types.ts`, `components/shell/Sidebar.tsx`, `web/e2e/helpers.ts` | T8 `Layout`; T15 Analitik link; T3/T17 helpers | T19 `PageMeta`; T17/T25/T27 helpers | T20 `TokenDTO`, Admin active; T25 helpers | 3a, 3b, 3c | Low | Union. |
| X-27 | `web/package.json`, `package-lock.json` | T9 `@tanstack/react-virtual` | T17 `yjs`, `@hocuspocus/provider`, `ws`; T21 TipTap collab/task-list | – | either | Medium (lockfile conflicts) | Never hand-merge the lockfile: take one side, run `npm install` in `web/`, commit `chore(web): regenerate lockfile after merging <lane>`. |
| X-28 | `api/internal/db/dbq/*` (generated) | B | every 3b Go task | every lane | – | Low | Never hand-merge; `make sqlc` (as all three plans say). |
| X-29 | E2E environment (ports 8780–8782; +8783/8784/8790 after 3b; DB `pm_e2e`) | lane W runs `make e2e` from T3 on | lane P runs E2E from T17 on | web lane and closeout | – | **High** | 3a F-5: one host mutex for every lane. |
| X-30 | CSP (`web/src/proxy.ts`, `app/layout.tsx`) | T3 | the collab WS is same-origin `/collab`, covered by `connect-src 'self' ws[s]://{Host}`; no 3b edit needed | T25 uses the 3a CSP check | 3a | Low | 3a F-9. |
| X-31 | Routes | `/api/analytics/overview`, `/api/projects/{id}/analytics`; web `/analytics`, `/p/[key]/analytics` | `/api/projects/{id}/pages[/trash]`, `/api/pages/{id}[/restore,/revisions,/collab-token]`, `/api/page-revisions/{id}`, internal `/internal/collab/*` (separate listener); web `/p/[key]/pages/…` | `/api/me/tokens…`, `/api/admin/tokens…`, `/api/projects/{id}/webhooks`, `/api/webhooks/{id}/…`, `/api/projects/{id}/import/{jira,linear}[/preview]` (beside the existing `/import/trello`), `/api/openapi.json`; web `/admin/tokens`, `/docs/api` | – | Low | No collisions. The proxy matcher (`(?!api|…)`) does not catch `/docs/api`. |
| X-32 | Advisory keys | – | 0x706d_0006, 0x706d_0016 | 0x706d_0007–0009, 0x706d_0015 | – | none | OK |

---

## Lane dependency graph (with the X-1 merge order)

```
START NOW (independent worktrees, from feat/fase-3 @daf8593)
  3a-S  T2 ───────────────► merge S ─┐
  3a-B  T1 ─► merge ckpt1 (0024/25) ─┴► T5 ─► merge ckpt2 (0026) ─► T6 ─► T7 ─► merge B final
  3a-W  T3 ─► T4 ─► [needs ckpt1 merged] T8 … T14 ─► [needs B final] T15 ─► T16 ─► T17 ─► merge W
  3b-P  T1 … T13 (T5 anytime) ─┐
  3b-Y  T14 ─► T15 ─► T16 ─────┴► merge Y into P ─► [3b F-1 ruled] T17 ─► [3b F-2 ruled] T18
                                 ─► [3a T1,T3,T4 in feat/fase-3] T19 … T27 ─► [0026 merged] ONE merge 3b (0027, protocol 4)
  3c-P  T1 ─► T2 ─► T3 ─► T4 ─► T5 ─► (hold) ─► merge P after 3b, then T12 at once
  3c-E  T6 ─► merge any time
  3c-M  T7 ─► T8 ─► T9 ─► T10 ─► T11 ─► (hold) ─► merge M after lane L

WAIT
  3c T12 (stage 2)  ← 3a-B final + 3b merged + 3c-P merged   (same sitting as the P merge: 3c F-4)
  3c-L T13…T17      ← 3c-P, 3c-E, 3b merged                  → merge L (0029)
  3c-K T18 ─► T19   ← T12 + L merged
  3c web T20        ← 3c-P + 3a-W + 3b merged
         T21        ← L;  T22 ← M merged;  T23 ← K
  3c closeout T24 ─► T25 ─► T26 ← everything
  Reality Checker 3a / 3b / 3c  ← only on a gap-free feat/fase-3; `pm` dropped and re-created first
```

Every E2E or perf run in any lane goes through the host E2E mutex (3a F-5).

## Ruling summary

| Must be ruled before any dispatch | Can wait until the named task |
|---|---|
| X-1 merge order / migration gaps; 3a F-5 / X-29 host E2E mutex; X-2 test file; X-3 README headings; 3a F-1 (`notify_test.go`); X-4 job order; X-7 auth signatures; X-8 / 3c F-4–F-6 visibility merge ownership; 3c F-7 (`testutil` import) | 3b F-1 (before T17), 3b F-2 (before T18), 3b F-3 (before T19), 3b F-5/F-7 (before T13), 3a F-2 (before T6), 3a F-3/F-4 (before T8), 3c F-10 (before T9), 3c F-5 (before T12), X-13/X-18/X-27 (at merge) |

## Controller rulings on the pre-flight (2026-12-12)
Ruling: every "proposed ruling" in this file (3a F-1…F-9, 3b F-3…F-9, 3c F-1…F-10, X-1…X-32) is adopted as written — they follow the spec (G64) and the code — cost if wrong: a merge-time fix.
Ruling (X-1): lanes may finish early but MERGE into feat/fase-3 only in migration order: 3a B checkpoint 1 (0024/0025) → 3a T5 (0026) → 3b single merge (0027) → 3c P (0028) + T12 immediately → 3c L (0029) → 3c M (0030). Lanes that finish early wait (they may merge feat/fase-3 into themselves). Never migrate `pm`; test DBs are fresh — cost if wrong: idle lanes.
Ruling (3a F-5 / X-29): the host mutex already exists — /tmp/claude-1000/s/113535846256/scratchpad/e2e.lock — and is binding for make e2e, make perf-board, make e2e-collab-recheck, make test-api, bench targets (common/implementer-common.md) — cost if wrong: none.
Ruling (3b F-1, dev Caddy /collab route): decided before 3b T17 is dispatched — the controller will add the route via the pm-app-dev Caddy (our own dev container) or a lane-local Caddy; not before.
Ruling (3b F-2, prodtest rehearsal colliding with the live pm-app stack): T18 does static checks only (compose config -q, bash -n, unit checks); the full rehearsal needs the OWNER's permission and a time window → asked at the end; recorded for the final report — cost if wrong: the collab deploy path is rehearsed later.
Worktrees for the start-now lanes (all from feat/fase-3 @daf8593): wt/f3a-s (3a S, feat/fase-3a-seed), wt/f3a-b (3a B, feat/fase-3a-api), wt/f3a-w (3a W, feat/fase-3a-web), wt/f3b-p (3b P, feat/fase-3-pages), wt/f3b-y (3b Y, feat/fase-3-collab), wt/f3c-p (3c P, feat/fase-3c-principal), wt/f3c-e (3c E, feat/fase-3c-egress), wt/f3c-m (3c M, feat/fase-3c-import).
Ruling (migrations, all Fase 3 lanes): NO `SET LOCAL lock_timeout` in migrations — the repo never used one, and a timeout leaves golang-migrate's schema_migrations dirty (proven on a throwaway DB: crashloop until a manual `migrate force`, which the README forbids). Instead the deploy README (3b T18 / 3c T26) says: during the api update do not run backup.sh or hold psql sessions open; the old api is stopped first (`up -d --no-deps api`) — cost if wrong: a migration waits on a stray lock instead of failing fast.
