# ===== final-review-api.md =====

# Fase 2 final whole-branch review: Go API half

Reviewer: Code Reviewer (read-only). Range `feat/fase-1-1..feat/fase-2` @514d9c8, `api/` only.
Checks run: `go build ./...` and `go vet ./...` in `api/` (Go 1.25.11), both clean. No DB was touched.

Summary: the API half holds together well across tasks. Every new write path I traced goes through
`mutation.Runner`/`db.WithTx` with `db.OnCommit`, takes the project lock first, and locks item rows in id
order. Item events are written only through `items.EmitItemChange`/`BulkEmitter`, and every bulk caller bumps
versions before `Change` (F18). Archive, intake, cycle, module, relation and attachment references are
cleaned up or tolerated consistently on delete and archive. All 31 event types the API emits are handled by
the web (`grep` of `web/src`). I found **no Critical** issues, **2 Important**, and **8 Minor**.

---

## Critical

None.

---

## Important

### I1. Rolling forward after a rollback window can leave intake requests stuck in the queue (no intake reconcile)
- **Where:** `api/internal/archive/reconcile.go:57` (`Reconcile` restores only archived items). `api/internal/workflow/intake.go:78` (`AcceptIntake` accepts only `IsOpenCategory` targets). `api/internal/workflow/intake.go:218` (`DeclineIntake`). Spec §5.0.6 "Rekonsiliasi saat maju lagi" lists only the archive, burndown and attachment repairs.
- **Failure scenario:** The api is rolled back to 1.1 for a day. The 1.1 board shows pending intake requests (accepted degradation), so a member drags one with a requester email to "Done". Fase 1.1 rule: it goes to Menunggu Konfirmasi, a round starts and an email is sent. The api rolls forward. The item still has `intake_state='pending'`, so it leaves the board and sits in the Intake tab in an awaiting status. The requester then confirms from `/r`, and the requester move is not intake-gated (`move.go` gates members only), so the item lands in Done while it is still in the intake queue. From there:
  - **Terima** returns 422 `invalid_status`, because the target must be open. The only way onto the board is to reopen finished work.
  - **Tolak** moves it to Dibatalkan.
  - Archive is refused (`item_in_intake`).
  
  The same happens to any request a 1.1 user started (In Progress, assigned): the work disappears from the board. Members get no hint, because the 1.1 move left no intake activity.
- **Fix:** Extend the roll-forward reconcile. In the same per-project, project-lock, BulkEmitter shape as `reconcileProject`, mark `intake_state='accepted'` (version bump, `intake_accepted` activity as Sistem, routed as `intake→board` = `item.created`) for live items with `intake_state IN ('pending','snoozed','declined')` whose status category is not where intake parks them:
  - pending/snoozed outside `backlog`/`unstarted`;
  - declined outside `cancelled`.
  
  Run it at start-up and in the hourly round next to `archive.Reconcile`, and add one line to spec §5.0.6 and to the README rollback note. Alternatively, document it as an accepted degradation, with a runbook query that lists these rows.

### I2. Attachments have no per-user or per-project quota; the only guard is 1 GiB free on a disk that is usually shared with Postgres and backups
- **Where:** `api/internal/attachments/service.go:43-45` (`MinFreeBytes`) and `api/internal/attachments/handlers.go:100` (the only capacity check). The 50-file cap is per item (`MaxPerItem`), so items × 50 × 20 MiB is unbounded. F25 asked to "consider per-user upload quota"; nothing was added.
- **Failure scenario:** Docker named volumes `uploads` and the Postgres data volume sit on the same host filesystem by default. One member (or a script on a stolen session) uploads 20 MiB files across many tasks. Each upload passes until the host has under 1 GiB free. From then on:
  - every user gets 507 `storage_full`;
  - Postgres has under 1 GiB for WAL, autovacuum and `pg_dump`;
  - `deploy/backup.sh` keeps 14 daily full `uploads-*.tgz` on the same disk, so every GiB uploaded costs about 15 GiB.
  
  No rate limit applies to uploads either. The cap is reached without any single request looking abnormal.
- **Fix:** Add a soft quota checked in `precheck` and again in `record` under the item lock, for example a per-project sum of `size_bytes` (config `UPLOAD_PROJECT_QUOTA_BYTES`, default such as 5 GiB; 409 `quota_exceeded` with Indonesian copy). Optionally add a per-user hourly byte budget via `httpx.RateLimiter`. Document in the deploy README that `uploads` belongs on its own volume or disk, and that backup retention multiplies its size.

---

## Minor

### M1. `item_relations` has no index on `project_id`, so every snapshot seq-scans the relations table
- **Where:** `api/internal/db/migrations/0015_item_fields.up.sql:26-41` (indexes only on `(from,to,kind)`, the relates pair, and `to_item_id`). `api/internal/db/queries/relations.sql:32-38` (`ListProjectRelations ... WHERE r.project_id = $1`, run by every `GET /projects/{id}/snapshot` through `relations.LoadProjectAny`).
- **Scenario:** The cost grows with relations across *all* projects, on the hottest read path (every board open and every resync).
- **Fix:** Add `CREATE INDEX item_relations_project_idx ON item_relations (project_id)` in a new additive migration 0023, plus an EXPLAIN test like `RequireInlinedVisibility`'s.

### M2. The declined-intake list pages on `updated_at`, which bulk operations rewrite, and has no supporting index
- **Where:** `api/internal/db/queries/intake.sql:52-64` (`ListDeclinedIntake`, keyset `(updated_at, id)`). `api/internal/intake/handlers.go:369-420`.
- **Scenario:** Several things bump `updated_at` on declined requests while someone is paging "Ditolak":
  - an admin deletes a cancelled status (`ReassignStatus` touches every declined request in it);
  - any PATCH of a declined request.
  
  Rows then jump to the top, and pages skip or repeat entries. The query also has no index for `(project_id, updated_at) WHERE intake_state='declined'`, so each page filters and sorts the project's whole item set.
- **Fix:** Key the list on a stable column, either a `declined_at` set by `SetIntakeDeclined` or `(created_at, id)`. Add a partial index `ON work_items (project_id, <key> DESC, id DESC) WHERE intake_state='declined' AND deleted_at IS NULL`.

### M3. `GET /projects/{id}/progress` reads the full scope and status history of every cycle ever created
- **Where:** `api/internal/cycles/progress.go:167-199` (`LoadProgress` loads all cycles). `progress.go:40` (`loadHistory` → `ListBurndownScope`/`ListBurndownStatus` for all their candidates).
- **Scenario:** After a year of weekly sprints, each Siklus/Modul page load replays every history row of every item that was ever in any cycle. Only the current state is needed, and ended cycles never change.
- **Fix:** Compute ended cycles with a cheaper "state at end" query, or limit `LoadProgress` to non-ended cycles plus the last N ended ones (paginate older). Alternatively, cache per cycle by `(cycle.version, max(history.at))`.

### M4. Per-item bulk operations sit close to the hub's 256-frame send queue
- **Where:** `api/internal/items/bulk.go:20` (`BulkThreshold = 100`, sized by "the hub closes a connection after 256 queued frames"). `api/internal/realtime/conn.go:20`.
- **Scenario:** A non-quiet bulk emits 2 frames per item (the item event plus `activity.created`): `detachChildren` on a parent with 100 sub-tasks, `ReassignStatus` of 100 live items, or `ArchiveColumn` of 100 items. That is about 200 to 203 frames in one dispatcher burst. A concurrent burst in the same project (another admin's reassign, an auto-archive round) pushes a slow tab past 256, and it is disconnected. This heals itself (reconnect and replay), but a phone on a slow link sees it reconnect.
- **Fix:** Count frames, not items. Either make `BulkEmitter.LogActivity` quiet above about 50 items, or set the threshold to `sendQueueSize/2 - headroom` and pin the relation in a test.

### M5. Personal saved views can be created and edited in an archived project
- **Where:** `api/internal/views/service.go:283` (`CreatePersonal` checks only `canView`). `api/internal/views/handlers.go:244-252` (the personal branch of `run`). Shared views get 409 `project_archived` through `RequireWrite`.
- **Scenario:** It is inconsistent with F32 ("all content writes answer 409 project_archived"). It is harmless, since a personal view is a user preference, but the web hides "Simpan view" in archived projects, so the API and UI disagree.
- **Fix:** Either document personal views as an intended exception in the `RequireWrite` doc comment (`mutation.go`) next to the other exceptions, or check `ProjectIsArchived` in `CreatePersonal`/`Update`.

### M6. Duplicated helpers that T22 did not consolidate
- **Where:**
  - `itemNotFound()` is redefined in 9 packages: `items/validate.go:109`, `workflow/handlers.go:44`, `intake/handlers.go:78`, `comments/handlers.go:49`, `relations/handlers.go:46`, `archive/handlers.go:61`, `attachments/service.go:201`, `search/lookup.go:36`. `mutation.ErrItemNotFound` already exists.
  - `errInvalidStatus()` appears 3 times: `workflow/rules.go:29`, `archive/bulk.go:29`, `intake/handlers.go:82`.
  - `uuidPtrEq`/`strPtrEq` appear in `items/subtasks.go:105`, `modules/service.go:330,337` and `cycles/service.go:279`.
- **Scenario:** A copy-text change (for example the 404 message) has to be made in 9 places, and one will drift.
- **Fix:** Use `mutation.ErrItemNotFound()` everywhere. Move `errInvalidStatus` to `items`, and the pointer comparisons to one small util package.

### M7. Fase 1.1 deletes during a rollback window leave orphans that only some paths repair
- **Where:**
  - Attachments: covered by the sweep's `MoveDeletedItemsAttachments`.
  - Children: covered by `liveParent`.
  - Relations: covered by the snapshot join.
  - Module memberships: rows stay on soft-deleted items. `ModuleProgress` hides them, but `ListItemModules` callers that load deleted items would see them (`LoadFull` for a deleted item is 404, so this is latent).
- **Scenario:** No user-visible failure today. It is recorded so Fase 3, which reads memberships for analytics, filters `deleted_at`.
- **Fix:** Optionally delete memberships in an `OnDelete` hook like relations, and sweep rows on already-deleted items in the hourly round.

### M8. `ListProjectRelations` includes relations that start from declined intake requests, which the client store never holds
- **Where:** `api/internal/db/queries/relations.sql:32-38` (both ends "not deleted", intake included). `api/internal/intake/handlers.go:321-353` (the duplicate action creates `duplicate_of` from a declined request).
- **Scenario:** The snapshot ships a relation whose `from_item_id` is in neither `items` nor `intake`, because declined requests are not in the snapshot. The web resolves it through lookup (F10), at the cost of one lookup call per declined duplicate on the target's panel. That call counts against the 60/min lookup limit when a task has many duplicates.
- **Fix:** Either exclude relations whose source is `intake_state='declined'` from the snapshot (the declined page can load them), or document it in `relations.LoadProjectAny`.

---

## Verified, no finding (for the record)
- **Migrations 0014–0022:**
  - additive;
  - backfills are data-safe (the 0014 rename loop, generated `search_vec`);
  - downs are ordered and complete, including the guarded `pg_trgm` drop;
  - new FKs are compatible with the 1.1 image: 1.1 never hard-deletes `work_items`/`statuses`/`users`, and `statuses.id` is referenced only by `work_items`;
  - the 1.1 binary's sqlc column lists never select `search_vec`;
  - `db.Migrate` tolerates the newer DB.
- **Archive:**
  - a status category change requires an empty status (soft-deleted and archived rows included), so closed→open cannot strand archived work;
  - `Reconcile` covers 1.1 moves of archived items.
- **Cycles:**
  - delete detaches live, archived and deleted items under lock in id order and writes scope rows;
  - the ended-cycle rule (F31) is enforced in create, PATCH, intake accept, sub-task inheritance and the carry-over target.
- **Intake:**
  - accept, decline, snooze and reopen all keep the single-bump invariant and route one event;
  - the unsnooze job and auto-archive skip archived projects and re-check under lock.
- **Visibility:**
  - every mutating route starts with `RequireWrite`/`RequireItemWrite` (statuses admin-only), with hidden → 404 per resource;
  - GET routes use `projects.Require` or the inlined `pm_visible_project_ids`;
  - attachment serve and list check visibility before revealing `uploads_disabled`.
- **Uploads:**
  - no lock or transaction during the stream;
  - recheck under the item lock;
  - blob cleanup on every failure path;
  - set-based sweep classification;
  - the 24 h grace runs from `deleted_at`.
- **Dead code:** the only unused production code is `filter.Match`, which the spec deliberately ships for Fase 3 (§5.9 ruling). The other unused exported names are `export_test.go` hooks.

# ===== final-review-web.md =====

# Fase 2 final review: web (feat/fase-1-1..feat/fase-2 @514d9c8)

Reviewer: Code Reviewer (read-only). Scope: cross-task seams and merge damage in `web/`.
Checks run: `npx eslint src` clean. `npx tsc --noEmit` is clean for `src/`; the only errors are in
`e2e/shortcuts.spec.ts` because `@axe-core/playwright` is in package.json and the lockfile but not
installed in this worktree's node_modules (environment, not code).

Summary: **Critical 0 · Important 2 · Minor 12**

Checked and found sound (no finding):
- ProjectSync: every Fase 2 entity is covered in snapshot (`byId`, `fase2`), resync, echo, tombstone
  and removal. Items and intake requests share one tombstone map and are routed by place. `putByPlace`
  routes confirm DTOs. `{removed}` goes through `dropItem`. `module.deleted` strips module_ids (F28).
  `label.deleted` also cleans intake. Attachment counts change without a version bump. Relations are
  dropped only on a permanent delete. Every `onApplied`/`onRemoteChange` subscriber (ArchiveScreen,
  useCycleInvalidation, useAttachments, useLookupInvalidation, Intake page, ItemPanel, board page)
  unsubscribes in its effect cleanup, so nothing leaks.
- Read-only: `itemReadOnly` is the single rule for the panel (ItemPanel.tsx:461), the palette
  (commands.ts:61), and shortcuts (they go through `palette.run`, which only runs offered commands).
  The board and list get `readOnly` from `useRouteArchived`. Intake bars and Buka lagi are hidden when
  the project is archived. Archive offers use `archiveBlockReason` from one source.
  `RouteProjectContext.archived` and the palette both read `(state.project ?? project).archived_at`,
  so they cannot disagree.
- Panel per context: cycles and modules are hidden for intake requests (ItemPanel.tsx:620-621,
  Fields.tsx:531). Sub-tasks and relations are hidden for requests. A read-only task renders
  `ReadOnlyFields`. Every page that mounts ItemPanel (board, cycle, module, intake, archive) also
  mounts `useLookupInvalidation`.
- Filter writes compose on `window.location.search` on the board and Intake (`nextFilterSearch`).
  FilterBar and FilterSheet use `usePendingFilters` and functional `change`.
- Board perf (F35): `OPEN_COLUMN_PAGE` 15, `CAPPED_COLUMN_PAGE` 50, pins and `pinTemps` are intact.
  Card is still `memo` with per-card `meta?.get(id)`. `cardMeta` reuses entry identity.

---

## Critical

None.

---

## Important

### I1. Sort direction toggle builds on the rendered sort, not the last written one (the views.spec:273 race is a product bug)
- `web/src/components/list/ListView.tsx:128`: `onClick={() => onSortChange({ key: sort.key, dir: … })}`
- `web/src/app/(app)/p/[key]/page.tsx:96-106`: `sort` comes from `searchKey` (useSearchParams).
  `setSort` reuses `window.location.search` for the other params but writes the `s` it is given.

**Scenario.** On the List the user picks "Dibuat" and clicks the direction button right away (this is
exactly what views.spec:290-291 does). `replaceState` writes `sort=created_at`. useSearchParams
returns the change in a transition (page.tsx:152 says so for the filter). The click lands before the
re-render. The button's closure still has `sort.key === "updated_at"` and writes `sort=-updated_at`,
which overwrites `created_at`. The user sees "Diperbarui, descending" instead of "Dibuat, newest
first". The spec's `toBe("-created_at")` is then flaky. The phone ListView sort control has the same
code path. F33 already fixed this for the filter, but the sort, added later in T35, did not follow it.

**Fix.** Make `onSortChange` take an updater, like `FilterUpdate`:
`setSort((s: ListSort | ((latest: ListSort) => ListSort)) => { const cur = new URLSearchParams(window.location.search); const latest = validSort(sortFromSearch(cur)); const next = typeof s === "function" ? s(latest) : s; … })`.
The toggle then sends `(latest) => latest && { key: latest.key, dir: latest.dir === "asc" ? "desc" : "asc" }`.
Cycle and module pages keep `useState`, whose functional `setSort` already has the same shape.
Add a unit test: select, then toggle, with no re-render in between.

### I2. Snackbars that appear while the Intake task sheet is open are hidden from screen readers, and clicking one closes the sheet
- `web/src/components/ui/Snackbar.tsx:79` renders in the AppShell, outside any dialog.
- `web/src/components/ui/Dialog.tsx:63-64`: `onPointerDownOutside` / `onInteractOutside` only exempt `[data-sysbar]`.
- Triggers: `web/src/app/(app)/p/[key]/intake/page.tsx:284-293` (snooze on the Ditunda tab keeps the
  row, so the sheet stays open), `:295-307` (Buka lagi from a declined request's panel: the sheet
  stays open), and `:320-323` (snooze error). Below 1280 px (`inline: wide` false) the Intake panel is
  the modal sheet, and that includes ordinary laptop widths.

**Scenario.** On a 1024 px laptop the user snoozes a request from the Ditunda tab or reopens a
declined one from its panel. Radix's modal `hideOthers` sets `aria-hidden` on the AppShell, so the
`role="status"` text "… dibuka lagi." or the error is never announced. The snackbar is also
`pointer-events-auto` above the overlay. Clicking its "Tutup" is a pointer-down outside the sheet, so
the panel closes, or the unsaved-draft prompt appears. The palette's own Notice already solves this
by portalling into the open panel (PaletteProvider.tsx:220-236). The Snackbar never adopted that.

**Fix.** Pick either option:
- (a) In `Snackbar`, portal into the topmost open `[role=dialog][data-item-panel]` when one exists, the
  same lookup the palette Notice uses.
- (b) Extend `keepOpenForSystemBar` to also ignore `[data-snackbar]`, and give the snackbar's live
  text a twin inside the panel, as `SysAnnouncer` does for the system bar.

Option (a) fixes both the announcement and the click.

---

## Minor

### M1. Dead export `relatedIds`
`web/src/lib/relations.ts:108`: nothing imports it, tests included. Delete it.

### M2. Dead `onSaved` prop on CycleDialog and ModuleDialog
`web/src/components/cycles/CycleDialog.tsx:23,48,97` and `web/src/components/modules/ModuleDialog.tsx:22,42,86`:
no caller passes `onSaved`. Remove it, or use it, for example to navigate to the new cycle once its echo lands.

### M3. Dead `locked` path in `Fields`
`web/src/components/item/ItemPanel.tsx:618` passes `locked={readOnly}`, but `Fields` renders
`EditableFields` only when `!readOnly` (Fields.tsx:347). So `locked` is always false there, and the
prop doc ("An archived project: the Fase 2 fields cannot be changed") is misleading. Drop the prop,
or keep it for a future "locked but not read-only" state and fix the doc.

### M4. "Papan sedang disinkronkan, coba lagi" and `failure()` are duplicated
The copy is defined 9 times: useItemPatch.ts:10, comments.ts:8, useMoveItem.ts:31, archive.ts:20,
deleteItem.ts:6, intake.ts:132, relations.ts:158, plus the literals in RequesterSection.tsx:105 and
PaletteProvider.tsx:314. The `failure(err, fallback)` helper is copied three times (archive.ts:53,
intake.ts:139, relations.ts:162). A copy change will miss one. Move both into one module, for example
`lib/api.ts` or `lib/mutation.ts`.

### M5. The "Hapus task?" confirm dialog is implemented twice
`web/src/components/item/ItemPanel.tsx:239-257` and `web/src/components/palette/PaletteProvider.tsx:392-416`
have the same title, description, buttons and busy and error handling. The palette copy adds focus
return. Extract a `DeleteTaskDialog` so copy and focus behaviour stay in sync.

### M6. Palette `localItems` and the archive check get one-shot iterators, and the palette memo never hits
`web/src/components/palette/PaletteProvider.tsx:372,379` pass `st.items.values()` (an iterator) as
`Iterable<Item>`. `CommandPalette.tsx:597` lists `props` as a `useMemo` dependency, so `groups`, and
with it `localTaskMatches` over the whole store, is recomputed on every render. ProjectScope
re-renders on every store publish because it calls `useProject`. Any second pass over the same
iterator, such as a StrictMode double-invoke or a future refactor that iterates twice, silently sees
an empty project. Fix: pass the `Map`, or `[...st.items.values()]` memoised on `st.items`, and list
the real dependencies.

### M7. N and "Buat task baru" in an archived project close the open panel and then do nothing
`web/src/components/palette/commands.ts:109-111` always offers `new-task` when there is a project
route. In an archived project there is no quick add. N (ShortcutsProvider onBubble) or the palette
command runs `afterTaskPanelCloses`, which clicks the panel's "Tutup", then finds no quick add, and
`focusQuickAdd` is a no-op. The user loses the panel for nothing. Do not offer `new-task` when the
project is archived; `buildCommands` needs a `projectArchived` flag outside the task context.

### M8. The palette applies a view differently from the views menu
`web/src/components/palette/PaletteProvider.tsx:545` uses `router.push(…viewToSearch(v, new URLSearchParams()))`.
`useSavedViews.pick` (useSavedViews.ts:145-152) writes with the history API and clears the notice.
On the same project page the palette version makes a server round trip, which page.tsx:183-185 warns
fails offline, and leaves a stale "Tampilan ini sudah dihapus." notice up. When already on
`projectPath`, use `history.pushState` with `viewToSearch(v, current)`. Better: route the click
through the same `pick`, which a small context could expose.

### M9. `useCardMeta` returns a new Map on every store change, so every memoised Column re-renders
`web/src/lib/subtasks.ts:96-131`: entries keep their identity, but `out` is always a new Map, and
`Column` (memo) takes `meta` as a prop (Board.tsx:440). Every store publish, comment events
included, re-renders every Column. Cards still bail out, and pages are capped, so this is a
regression risk for F35 rather than a measured one. Fix: return `prev` when `out.size === prev.size`
and every entry is `===`.

### M10. Declined requests opened in the panel are editable, but edits flicker, and S/A/I/P/L do nothing there
`web/src/components/item/ItemPanel.tsx:461` treats a lookup-only declined request (Intake › Ditolak) as
writable. `useItemPatch` → `patchItem` is a no-op for an id the store does not hold, so after a save
the field shows the old lookup value until the `intake.updated` echo invalidates and refetches the
lookup. Meanwhile the palette's `item` (PaletteProvider.tsx:247-253) only looks in `items` and
`intake`, so the panel's own shortcuts are silently unavailable for it. Decide the rule: either make
declined requests read-only (`itemReadOnly` plus `intake_state === "declined"`, with Buka lagi as the
only action), or optimistically update the lookup cache (`qc.setQueryData(lookupQueryKey(key))`) on
save.

### M11. A cycle or module deleted elsewhere unmounts an open task panel without asking
`web/src/app/(app)/p/[key]/cycles/[id]/page.tsx:127-136` and `modules/[id]/page.tsx:~119-128`: when the
cycle or module disappears, the page returns the "… tidak ditemukan" notice in place of everything,
ItemPanel included. A comment being typed is lost without the "Buang komentar…?" prompt. Description
drafts survive through `descriptionDraft`. Keep rendering `ItemPanel` under the notice when `itemKey`
is set.

### M12. Copy and consistency nits
- Trailing periods are inconsistent between sibling messages: "Siklus tidak ditemukan" and "Modul
  tidak ditemukan" (cycles/[id]/page.tsx:128, modules/[id]/page.tsx:120) vs `NOT_FOUND` "Task tidak
  ditemukan." (lookup.ts:38). Also "Gagal mengarsipkan task" (archive.ts) vs "Gagal menambah relasi.
  Coba lagi." (relations.ts:156). Hand these to the UI Designer pass.
- `useCycleInvalidation` invalidates `["burndown"]` for every project (useCycleData.ts:80). Scope it
  to the project's cycle ids, or put the project id in the burndown key.
- Palette "Tugaskan ke saya" builds the list from the rendered `item.assignee_ids`
  (PaletteProvider.tsx:327-330), while the A level reads the latest copy via `toggleIn` (:277-281).
  Use `toggleIn`'s read for both, in the same "compose on latest" spirit as I1.

# ===== final-review-appsec.md =====

# Fase 2 final AppSec review (feat/fase-1-1..feat/fase-2 @514d9c8)

Reviewer: Application Security Engineer. Read-only review: no edits, no commits, no DB access, no network scans.
Scope: api T1, T4, T5, T6, T7, T8, T10, T12, T13, T14, T18, T19, T21, T22; web T28, T29, T35, T36.
Rulings checked: F21, F22, F25, F32/F32b, F33.

## Summary

| Severity | Count |
|----------|-------|
| Critical | 0 |
| High     | 0 |
| Medium   | 1 |
| Low      | 5 |
| Info     | 3 |

No exploitable authorization or visibility flaw was found. Visibility is enforced inside SQL for every
many-row read. The single-object paths resolve the project, then call `RequireWrite`/`projects.Require`.
Cross-project ids give the same 404/422 as missing ids. The one Medium is a resource-exhaustion gap in
attachments.

## Medium

### M1. Attachments have no per-user/per-project quota or upload rate limit, so anyone can fill the disk
- `api/internal/attachments/handlers.go:65-124` (upload: no limiter, no quota). `:81` checks only the
  declared size. `:100` is the only space guard.
- `api/internal/attachments/service.go:43-45` (`MinFreeBytes = 1 GiB`), `:28-52` (per-file 20 MiB, 50 per task).
- Deploy: the `pm-app_uploads` named volume sits on the same host filesystem as the Postgres volume
  (`deploy/README.md:97,252`).
- **Exploit scenario:** write access equals view access (`mutation.RequireWrite`), and public projects are
  writable by every user. Any authenticated user can script `POST /api/items/{id}/attachments`: 20 MiB
  each, 50 per task, with new tasks created freely.
  - The disk fills until only 1 GiB is free. From then on, every upload in the office gets 507.
  - Postgres (WAL, temp files, autovacuum) on the same filesystem is left with ~1 GiB headroom. The
    daily `uploads-*.tgz` backups (14-day retention) grow with it.
  - Each image upload can also take up to 512 MiB of decode budget and the CPU for it. Each upload may
    hold a connection and a tmp file for up to `ReadDeadline` = 10 min (`handlers.go:128`), with no
    per-user concurrency bound.
  - Ruling F25 deferred "consider per-user upload quota"; it is still open.
- **Fix:**
  1. Add a per-user `httpx.RateLimiter`, e.g. 30 uploads/min, checked before the pre-check. Add a
     per-user in-flight cap, e.g. 3 concurrent uploads, through a `map[userID]int` under a mutex.
  2. Add a per-user rolling byte quota, checked in `precheck` and again in `record` under the project
     lock: `SELECT coalesce(sum(size_bytes),0) FROM attachments WHERE uploader_user_id=$1 AND created_at > now()-interval '24 hours'`.
     A 1–2 GiB/day default is enough, plus an optional per-project total cap. Answer 429/507 with a
     clear message.
  3. In deploy, put uploads on their own filesystem or a size-limited volume (separate disk or XFS
     project quota). Alternatively, make `MinFreeBytes` a percentage, e.g. max(1 GiB, 10%), so the
     database keeps headroom.

## Low

### L1. The archive list turns an invalid-UTF-8/NUL `q` into a logged 500
- `api/internal/archive/handlers.go:197-202`. `q` from the query string goes to Postgres unvalidated.
  `?q=%FF` or `?q=%00` raises 22021 and the response is 500 "internal" plus an error log line. Search
  already rejects these (`search/handlers.go` parseRequest).
- **Scenario:** a noisy-log / 500 generator for any viewer. No data exposure.
- **Fix:** reject with 422 `invalid_query` when `!utf8.ValidString(q) || strings.ContainsRune(q, 0)`,
  the same check as search.

### L2. Members can send unlimited requester emails (decline/reopen loop)
- `api/internal/intake/handlers.go:240-305` (decline, reopen).
- `api/internal/workflow/intake.go:230-245`: decline goes through `transition` and `SendCancelled`
  (`workflow/emails.go:104-114`). The dedupe key includes the version, so every decline is a new email.
- **Scenario:**
  1. A member creates an intake request with `requester_email` set to any external address and a title
     of their choosing.
  2. They loop decline → reopen. Each loop queues one "cancelled" email, from the office's mail domain,
     carrying the attacker's title.
- This is the same class as Fase 1's cancel/developer-reply paths (pre-existing); intake adds a two-call
  loop. Insider-only.
- **Fix:** throttle per recipient in `mail.Enqueue` for the requester kinds, e.g. at most N per address
  per hour, like `members/reset.go` `resetsPerAddressPerHour`. Optionally send no second `cancelled`
  for the same item within 24 h.

### L3. Blob and directory permissions are still 0644/0755, but the README says 0600/0700 is now possible
- `api/internal/storage/disk.go:16-23` (`dirMode 0o755`, `fileMode 0o644`, with a comment saying the
  backup runs as the operator uid).
- `deploy/README.md:280` now says the tar runs as 65532, "sehingga blob lampiran boleh tetap mode 0600/0700".
- **Scenario:** any other uid that gets a read mount of the volume can read every attachment
  (defense in depth only).
- **Fix:** set `0o700`/`0o600` and update the comment, since backup/restore already run as 65532.

### L4. No caps on relations, modules or cycles per project: snapshot amplification
- `api/internal/relations/service.go` (Create), `modules/service.go`, `cycles/service.go`. Every row is
  sent in every snapshot: `projects/snapshot.go` Loaders.
- Shared views are capped at 50 (`views/service.go:66-69`). Relations, modules and cycles have no cap;
  cycles are bounded only by non-overlapping dates.
- **Scenario:** a scripted writer creates ~10^5 relations or modules. Every board load and reconnect for
  every member then downloads them (slow boards, memory pressure).
- **Fix:** cap per project, e.g. relations ≤ 200 per item and ≤ 20 000 per project, modules ≤ 200,
  cycles ≤ 500. Return 409 `too_many_*`.

### L5. Archive-all-in-column and status reassign are unbounded per request
- `api/internal/archive/bulk.go:49-85` (`LockArchivableInStatus` locks every closed item of a status
  in one tx).
- Any writer can hold the project lock for seconds on a large column. Status delete (`workflow/reassign.go`)
  is admin-only (2000 items ≈ 3.7 s).
- Already noted at T4/T8 as latency. From a security view it is a cheap project-wide write stall.
- **Fix (optional):** process in batches of ≤ 500 per tx, or add a per-user limiter on `archive-closed`.

## Info

- **I1. govulncheck was not run.** It is not installed in `~/doni/.tools` or `~/go/bin`. Installing it
  needs network and changes the module cache, which is out of a read-only review.
  - `golang.org/x/image` is pinned at v0.45.0, the first fixed version for GO-2026-6222 (T12). A newer
    v0.49.0 already exists in the local module cache.
  - Run `govulncheck ./...` in CI (F25 / T23 deploy note) before release.
- **I2. `npm audit --omit=dev` in `web/`: found 0 vulnerabilities.** The only dependency change in
  range is dev-only (`@axe-core/playwright`).
- **I3. "Terakhir dibuka" keeps item keys in `localStorage`.**
  - Storage key `pm-recent:<userId>` (`web/src/lib/recentItems.ts`), never titles. Keys of private
    projects stay readable to anyone using the same device profile until logout or the login page.
  - This is the accepted design: it is cleared by `clearAllRecent()` in `UserMenu.tsx:29` and
    `login/page.tsx:27`, and each key is re-resolved through lookup, so a lost-access key drops out.

## Verified (no finding)

- **Visibility in SQL.**
  - `pm_visible_project_ids` is a single-SELECT, inlinable function (0012). It is joined in FROM in
    search (each UNION branch, before LIMIT), lookup, notifications and the project lists.
  - Single-project reads call `projects.Require`, which wraps `pm_can_view_project`: archive list,
    intake declined list, statuses usage, module/cycle progress, burndown (via the cycle's project),
    attachment list/serve and personal views.
  - Writes call `RequireWrite` first in the tx; it takes the project lock, then checks visibility.
- **No cross-project smuggling.**
  - Relations check source and target project plus intake state, with one 422 for every case.
  - Parent: `checkParent` checks project, intake, archived and depth.
  - Cycle: `CycleOpen` requires `project_id ==`. Carry-over checks the target with `CycleOpen`
    against the source cycle's project.
  - Modules: `ModulesInProject`. Module lead: `ValidAssignees`.
  - Accept status, archive-closed status and status-delete `move_to` are all checked against the
    project's own statuses.
  - View filters: `filter.Validate` against the view's project, F33 caps (100 per list, q ≤ 200,
    canonical JSON ≤ 8 KiB).
  - Duplicate goes through `relations.Create` with `FromIntakeDuplicate` and rolls back the decline
    on failure.
- **Attachments.**
  - Type is sniffed server-side, never taken from the client.
  - Served with `Content-Disposition: attachment` plus RFC 5987 `filename*` (quote and backslash
    neutralised), `nosniff`, `CSP: sandbox; default-src 'none'`, `CORP: same-origin`,
    `private, no-cache` + ETag, `Vary: Cookie`.
  - Storage keys are 64-hex and server-generated, checked by `checkKey`; file names never touch
    paths, so there is no traversal.
  - Name sanitising strips C0/C1, Cf (bidi) except ZWJ, Zl and Zp.
  - The read is capped by `MaxBytesReader` and the body is streamed outside any tx.
  - Decode is bounded by `MaxPixels` and the weighted 512 MiB budget. The WebP VP8X/VP8L size
    mismatch is fixed in x/image v0.45.0. Panics are recovered.
  - `record` re-checks under the locks: active user, visibility, item lock, archived, count < 50.
  - Sweep classifies keys in one snapshot, with grace from `deleted_at`; tmp files are swept.
  - The requester page never shows attachments (test).
- **Archive and project archive.**
  - Item archive/unarchive run `RequireItemWrite`.
  - Project archive/unarchive, settings and members use `RequireAdminProject` (404 hidden → 403
    non-admin; F32).
  - The resend exception is allowed and documented (F21b/F32b). Unsnooze and auto-archive skip
    archived projects. `?archived=` accepts only ""/0/1.
- **Intake.** Accept, decline, snooze, reopen and duplicate run `RequireItemWrite` before the item
  lock, and state is re-checked under the lock (409 `not_in_intake`). Snooze date is bounded to
  today < d ≤ +365. The reason is capped at 1000 runes. Accepting a request that has a requester email
  sends no email.
- **Views.**
  - A personal view is readable and writable only by its owner while they can view the project;
    otherwise the answer is the same 404 `view_not_found`.
  - Personal views emit no project event: only the user frame `views_changed`.
  - Personal name uniqueness is per (project, owner), so 409 is no oracle on other users' names.
  - Shared views use `RequireWrite` and are capped at 50.
- **Other API checks.**
  - **Mutation id:** `X-Client-Mutation-Id` is validated (≤ 64 printable ASCII) before any tx on every
    new mutation, including upload, intake, views and statuses (via `Runner.Run`).
  - **Rate limits:** search and lookup are limited to 60/min per user, with `statement_timeout` 3 s and
    the ts_headline input capped at 8192.
  - **Logs:** new `slog` lines carry ids and counts only. There is no email, title or query text, and
    the search failure log omits `q`.
- **Web caches.**
  - The login page calls `qc.clear()`, so lookup, search, by-id lookup, attachments and personal views
    are all cleared on account switch. Logout and the login page call `resetUploads()`,
    `clearAllDrafts()` and `clearAllRecent()`.
  - Personal views are cached under `['views', projectId, meId, 'personal']`.
  - Snippets and file names render as React text. There is no `dangerouslySetInnerHTML` in range.
  - Attachment links use `download` and the encoded id. Thumbnails always come from `/thumb` (a
    server-rendered JPEG).

# ===== final-review-ui.md =====

# Fase 2: review UI final (UI Designer, read-only)

Kode yang direview: worktree `pm-app-wt/f2b`, branch `feat/fase-2-fixweb` @08268ca (kodenya sama dengan `feat/fase-2`).
Acuan: spec §5 (`docs/superpowers/specs/2026-12-11-fase-2-design.md`), `rulings.md`, `web-notes.md`, `final-review-web.md`.

Cara mengambil screenshot: satu spec sementara (`web/e2e/zz-ui-final.tmp.spec.ts`, sudah dihapus, `git status` bersih) dijalankan lewat `flock … make e2e`, 2 test, keduanya lulus (11,1 menit).
- Spec itu membuat sendiri proyek BIL (siklus berjalan, akan datang, dan berakhir; 2 modul; 10 task; 3 task arsip; 5 permintaan intake: menunggu, ditunda, ditolak; 3 lampiran; 1 view bersama dan 1 view pribadi) dan proyek kosong KOS.
- Lebar: 1440, 1024, 1280, 768 (desktop, `setViewportSize`) dan 390 (HP: `isMobile`, `hasTouch`). Tema terang dan gelap diatur lewat `colorScheme` plus `localStorage pm-theme`, sebelum halaman dibuka.
- Keadaan gagal dibuat dengan `page.route` (500), keadaan memuat dengan respons yang ditahan 8 detik.

Catatan lingkungan (bukan bug):
- Emoji tampil sebagai kotak karena Chromium headless tidak punya font emoji.
- Lingkaran "N" di kiri bawah adalah indikator dev Next.js.
- Tanggal `mm/dd/yyyy` mengikuti locale browser headless.
- Garis ideal burndown yang datar di 0 berasal dari data seed (siklus dimundurkan tanggalnya, task ditambah hari ini). Itu sesuai rumus spec: ideal = cakupan di akhir hari pertama.

## Ringkasan

**Putusan: Needs changes. Important 2 · Minor 14.** Keduanya perbaikan kecil (1–3 baris). Selain itu tidak ada pelanggaran token: semua warna lewat `var()` atau utilitas token. Pengecualian yang disengaja adalah `text-white` di toast, snackbar, dan lightbox yang selalu gelap.

Hal yang sudah sesuai spec dan rapi di kedua tema dan ketiga lebar:
- header tiga baris §5.4 (tab bergaris bawah h-10; chip yang bisa digeser 44 px di HP; lencana Intake);
- Status (baris, ↑/↓ di HP, teks bantu yang terlihat di bawah select nonaktif, form tambah, dialog terblokir);
- Arsip (daftar, cari, tanpa hasil, kosong, skeleton, gagal; panel arsip dengan banner dan isian teks hanya-baca);
- Intake (split view non-modal ≥ 1280, sheet dengan bilah aksi lengket < 1280 dan di HP, dialog Terima/Tolak, menu Tunda, tab Ditunda/Ditolak, Buka lagi);
- Siklus (grup, kartu, dialog, ringkasan sebelum grafik, grafik token-only dengan label di ujung garis dan "Hari ini", tabel dengan caption, banner berakhir, grafik gagal);
- Modul (kartu, detail progres task dan poin, dialog);
- Lampiran (grid 4 kolom, baris file, lightbox gelap dengan panah, dialog hapus, gagal inline);
- Tampilan (menu dengan dua grup, chip "Diubah" dengan tiga aksi, dialog simpan, "Tampilan: Semua task" di sheet HP);
- palette (kosong, query dengan sorotan, perintah task, tingkat "Ubah status ›", gagal, sheet penuh di HP);
- overlay "?" (tiga grup, `<kbd>`, catatan Ctrl K, tautan pengaturan).

---

## Important

### I1. Palette: awalan `>` tanpa perintah yang cocok menampilkan kotak kosong tanpa pesan
- Bukti: `light-1440-palette-commands.png` (`>status` tanpa panel task: hanya input dan footer).
- `web/src/components/palette/CommandPalette.tsx:764`: pesan "tidak ada" hanya muncul untuk tingkat bertingkat (`level !== null && level !== "archive" && flat.length === 0`). Grup Task, yang memakai `noMatchText` di :728-731, tidak ada di mode perintah saja.
- Akibatnya pengguna yang bisa melihat layar tidak mendapat keadaan §5.11 "Tidak ada yang cocok dengan "{q}"." (live region tetap bicara).
- Perbaikan:
  ```tsx
  {(level !== null ? level !== "archive" : commandsOnly) && flat.length === 0 && (
    <p aria-hidden className="px-2 py-2 text-sm text-muted">{noMatchText(text)}</p>
  )}
  ```
  `text` di sini sudah tanpa `>`. Bila belum, pakai `parseQuery(state.query).text`.

### I2. Intake ≥ 1280 px: keadaan kosong hanya mengisi kolom kiri, kolom kanan kosong
- Bukti: `light-1440-empty-intake.png`, `dark-1440-empty-intake.png`, `*-1440-empty-intake-snoozed.png`.
- "Semua permintaan sudah disaring." adalah keadaan tetap yang paling sering dilihat (tujuan Intake). Di lebar desktop utama, kotaknya hanya selebar kolom kiri grid, dan separuh kanan kosong tanpa bingkai. Halaman tampak rusak.
- `web/src/app/(app)/p/[key]/intake/page.tsx:491`: grid split dipakai walau tidak ada baris. Placeholder kanan (:503-509) memang sengaja disembunyikan bila `shown.length === 0`.
- Perbaikan: aktifkan split hanya bila ada isi atau panel terbuka:
  `cn(wide && (shown.length > 0 || itemKey) && "grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(28rem,1.15fr)] gap-4")`.
  Bungkus juga kolom kanan dengan syarat yang sama (`{wide && (shown.length > 0 || itemKey) && (…)}`). Keadaan kosong, gagal, dan tanpa hasil filter lalu memakai lebar penuh, sama seperti di 1024.

---

## Minor

Diurutkan per permukaan.

### Header dan toolbar §5.4
- **M1. Placeholder kotak cari terpotong.** "Cari kode atau juc" muncul bila chip "Diubah" atau filter aktif menyempitkan kotak ke `min-w-40`; di HP jadi "Cari kode atau j".
  - Bukti: `light-1440-views-modified.png`, `light-390-board.png`.
  - `web/src/components/filter/FilterBar.tsx:412,417`.
  - Perbaikan: placeholder lebih pendek, "Cari task" (aria-label tetap "Cari task"). Atau naikkan ke `min-w-48`.
- **M2. Toolbar 768–1440 makan tiga baris.** Di 768/1024 urutannya: baris 1 [Tampilan][Cari][Filter · 2][Hapus filter], baris 2 hanya jumlah + Papan|Daftar rata kanan, baris 3 chip. Di 1280/1440 jumlah dan pengalih selalu turun sendirian ke baris 2.
  - Bukti: `light-768-board-filtered.png`, `light-1024-board-filtered.png`, `light-1280-board-filtered.png`.
  - Perbaikan (`FilterBar.tsx`, render chip): taruh chip di baris flex-wrap yang sama dengan `countNode`/`trailing` (chip `order-[9]`, jumlah `order-last ml-auto`). Dengan begitu baris 2 = chip … jumlah | pengalih, dan satu baris hemat. Tidak menghalangi rilis.
- **M3. Saat snapshot gagal, baris tab hanya berisi "Task".** Di /cycles, /modules, /intake tidak ada tab yang aktif, jadi pengguna kehilangan posisinya.
  - Bukti: `light-1024-fail-cycles.png`, `light-1024-fail-intake.png`.
  - `web/src/components/project/ProjectTabs.tsx:30`.
  - Perbaikan: pada `status === "error"`, kembalikan `"all"` bila rute saat ini adalah tab Fase 2 (`activeTab(pathname)` bukan `""`/`null`). Hanya-Task cukup untuk `forbidden`.

### Status
- **M4. Sudut daftar status tidak membulat.** `<li>` ber-`bg-surface` bersudut kotak menimpa lengkung `rounded-card` milik `<ul>` (tidak ada `overflow-hidden`), jadi keempat sudutnya tampak siku.
  - `web/src/components/settings/StatusSettings.tsx:284,311` (ul) dan `:414` (li).
  - Perbaikan: tambahkan `first:rounded-t-card last:rounded-b-card` pada li di :414 dan pada li hanya-baca. Jangan pakai `overflow-hidden` pada ul, karena bayangan baris yang diseret ikut terpotong.

### Arsip, Intake, Siklus, Modul: konsistensi antarhalaman
- **M5. Judul halaman tidak seragam.**
  - Arsip dan Intake memakai `h2 text-lg font-bold` + ikon (`ArchiveScreen.tsx:117`, `intake/page.tsx:424`).
  - Siklus dan Modul memakai `h2 text-xl font-bold` tanpa ikon (`cycles/page.tsx:109`, `modules/page.tsx:91`).
  - Di keadaan kosong, Siklus dan Modul tidak punya judul sama sekali (`cycles/page.tsx:102`, `modules/page.tsx:84`).
  - Perbaikan: satu pola, misalnya `flex items-center gap-2 text-lg font-bold` + ikon `CalendarRange`/`Boxes`. Tampilkan baris judul juga saat kosong, dengan tombol "Buat …" tetap di dalam kartu kosong.
- **M6. Keadaan gagal memuat punya lima gaya berbeda.** Copy-nya sudah sesuai §5 semua.
  - `CycleNotice`: kartu + shadow, judul `text-lg font-bold`, tombol **primary**.
  - Arsip/Intake: kartu tanpa shadow, `font-semibold text-text`, tombol secondary.
  - Status: rata kiri, `text-danger`.
  - Lampiran: pita `bg-danger-bg`.
  - Grafik: inline.
  - Perbaikan: satu komponen `LoadFailed({ text, onRetry, busy })` = `role="alert"`, `font-semibold text-text`, Button `variant="secondary"` "Coba lagi". Pakai di `CycleCard.tsx` (`CycleNotice` untuk keadaan gagal), `ArchiveScreen.tsx:~155`, `intake/page.tsx:~360`, `StatusSettings.tsx:266-273`. Lampiran dan grafik boleh tetap inline.
- **M7. Keadaan kosong tidak seragam.**
  - Siklus/Modul: kartu solid + shadow, `text-text`.
  - Arsip: dashed, tanpa ikon (`ArchiveScreen.tsx:~162`).
  - Intake: dashed + ikon.
  - Perbaikan: pola Intake (dashed, ikon `size-6 text-muted`, `text-muted`) untuk Arsip; ikon `Archive`.
- **M8. Warna skeleton berbeda.** Arsip dan Intake memakai `bg-border` (`ArchiveScreen.tsx:147-149`, `IntakeList.tsx:33-36`), Status/Siklus/tab memakai `bg-muted/20` + `motion-reduce:animate-none`. Di tema gelap `bg-border` hampir tak terlihat di `surface`. Perbaikan: `bg-muted/20`.

### Intake
- **M9. Panel inline membuang 56 px di kanan.** Body panel memakai `md:pr-14` (ruang untuk tombol × versi sheet), padahal di varian inline tombol × ada di bilah aksi. Akibatnya isian berhenti ±56 px sebelum tepi, dan ⋯ di header tidak sejajar dengan ×.
  - Bukti: `light-1280-intake-panel.png`, `light-1440-intake-panel.png`.
  - `web/src/components/item/ItemPanel.tsx:520`.
  - Perbaikan: `intake?.inline ? "md:p-6" : "md:p-6 md:pr-14"`. Sesuaikan `IntakeActionBar.tsx:53` (`-mr-14 pr-16` → `-mr-6 pr-6`).
- **M10. Dua tombol ⋯ berdekatan dengan isi berbeda.** Satu di bilah aksi (Tandai duplikat, Tunda), satu di header panel (aksi task). Secara visual ambigu.
  - `web/src/components/intake/IntakeActionBar.tsx`.
  - Perbaikan: beri tombol bilah teks terlihat "Lainnya" + ikon `ChevronDown`, atau ikon `Clock`/`Copy`. aria-label yang ada boleh tetap.
- **M11. Placeholder panel kanan salah untuk tab Ditolak.** Teksnya "Pilih permintaan untuk melihat detail dan menyaringnya." (`intake/page.tsx:507`), padahal permintaan di tab Ditolak sudah disaring. Perbaikan: "Pilih permintaan untuk melihat detailnya." untuk tab `declined`.

### Siklus
- **M12. Target sentuh pengalih "Poin | Jumlah task" di HP 40 px.** `web/src/app/(app)/p/[key]/cycles/[id]/page.tsx:343` memakai `min-h-10`; ubah ke `min-h-11 md:min-h-8`. Wadahnya `p-0.5` tetap.
- **M13. Banner siklus berakhir memakai border netral.** `web/src/components/cycles/CarryOverBanner.tsx:35` memakai `border-border`, sedangkan banner peringatan lain (`ArchivedBanner.tsx:34`, `ProjectArchivedBanner.tsx:39`) memakai `border-warning-fg/30`. Samakan.

### Palette dan istilah
- **M14. Copy dan tipografi kecil.**
  - Kunci task dan proyek di palette memakai `font-mono` (`CommandPalette.tsx:276,556`), satu-satunya tempat di app. Kartu, Daftar, dan Arsip memakai sans `tabular-nums`. Perbaikan: `font-semibold tabular-nums`.
  - Kolom Daftar "Penanggung jawab" (`web/src/components/list/ListView.tsx:64`, warisan Fase 1) sekarang bentrok dengan "Penanggung jawab" modul (lead), sementara filter dan panel memakai "Penerima tugas". Perbaikan: label kolom "Penerima tugas".
  - Placeholder contoh tidak seragam: "Mis. Pembayaran" (`ModuleDialog.tsx:105`) vs "Misalnya: Bug saya minggu ini" (dialog Simpan tampilan). Pilih satu: "Misalnya: Pembayaran".

---

## Cakupan yang tidak tertangkap screenshot (jujur)
- **Lampiran di HP:** bagian Lampiran tertutup secara bawaan di HP, jadi grid, lightbox, dan dialog hapus versi 390 tidak difoto (step gagal di 390 terang dan gelap). Kode `AttachmentsSection.tsx` menunjukkan tombol "Tambah lampiran" 44 px dan grid 3 kolom. Lightbox layar penuh di HP tidak diverifikasi visual.
- **Dialog hapus status dengan select tujuan:** yang dibuka adalah "In Progress", status `started` satu-satunya, sehingga yang tampil varian terblokir. Varian "N task (termasuk M di arsip) akan dipindah ke:" hanya direview dari kode (`DeleteStatusDialog.tsx`) dan sudah dicakup `e2e/statuses.spec.ts`.
- Snackbar Urungkan arsip, dialog "Arsipkan semua di kolom", Tandai duplikat, dan Tunda › Pilih tanggal tidak difoto; dicakup `archive.spec.ts`/`intake.spec.ts`.

## Daftar screenshot
Folder: `/tmp/claude-1000/s/113535846256/scratchpad/ui-final/`. Nama berkas `{tema}-{lebar}-{permukaan}.png`, tema `light`/`dark`.

Lebar 1440, 1024, dan 390, kedua tema:
- Papan dan Daftar: `board`, `board-filtered`, `list`.
- Tampilan: `views-menu`, `views-save-dialog`, `views-modified`, `views-modified-menu` (desktop); `views-sheet`, `views-menu` (390).
- Palette dan pintasan: `palette-empty`, `palette-query`, `palette-nomatch`, `palette-commands`, `palette-task`, `palette-nested`, `shortcuts`.
- Panel dan lampiran: `panel-top`, `attachments`, `lightbox`, `attachment-menu`, `attachment-delete-dialog` (yang dari lampiran: desktop saja).
- Status: `settings-full`, `status-add`, `status-delete-dialog`.
- Arsip: `archive`, `archive-nomatch`, `archived-panel`.
- Intake: `intake`, `intake-panel`, `intake-accept`, `intake-decline`, `intake-more`, `intake-snoozed`, `intake-declined`.
- Siklus: `cycles`, `cycle-dialog`, `cycle-detail`, `cycle-detail-full`, `cycle-chart-focus`, `cycle-table`, `cycle-ended`, `cycle-upcoming`.
- Modul: `modules`, `module-dialog`, `module-detail`.
- Keadaan kosong: `empty-cycles`, `empty-modules`, `empty-intake`, `empty-intake-snoozed`, `empty-archive`.

Lebar 768 dan 1280, kedua tema (pita header §5.4): `board-filtered`, `intake`; 1280 juga `intake-panel`.

Keadaan gagal dan memuat (`1024` kedua tema; `390` gelap):
- gagal: `fail-archive`, `fail-intake-declined`, `fail-statuses`, `fail-burndown`, `fail-cycle-progress`, `fail-attachments`, `fail-palette`, `fail-cycles`, `fail-modules`, `fail-intake`;
- memuat: `loading-archive`, `loading-statuses`, `loading-cycles`.

Berkas `desk-*`, `phone-*`, `probe-*` di folder yang sama berasal dari sesi sebelumnya, bukan dari review ini.

# ===== fixwave-api-report.md =====

# Fase 2 fix wave — API lane report

Agent: Backend Architect. Worktree `/home/probersama/doni/pm-app-wt/be2`, branch `feat/fase-2-fixapi` (base 514d9c8). Not pushed, no stash, no branch switch, no subagents. Only `api/` and `deploy/README.md` changed.

## Commits (514d9c8..HEAD)
- efae8e0 fix(api): attachment blobs 0600 and upload dirs 0700
- d2b6792 fix(api): archive list answers 422 invalid_query for invalid UTF-8 or NUL in q
- 6741377 refactor(api): one item_not_found, one invalid_status, one pointer compare
- 70fa25e fix(api): hub send queue holds 1024 frames, sized for bulk bursts
- ca9ba16 feat(api): migration 0023 — relations project index, stable Ditolak cursor, quota columns
- 30dee4a feat(api): per-user and per-project upload quotas
- e972f14 fix(api): roll-forward accepts intake requests a rolled-back api moved; module memberships follow deletes
- efcef96 fix(api): at most 5 requester cancelled emails per address per 24 h
- 826340a fix(api): cap cycles and modules per project and relations per task
- b84b526 fix(api): archive-closed refuses a column of more than 1000 tasks
- 4a32070 docs(api): personal saved views stay writable in an archived project
- b51f77b perf(api): GET /progress reads only running cycles' history
- 9dad1df docs(deploy): upload quotas, a separate uploads volume, roll-forward repairs
- 3c82e4f test(api): the 0017 migration test sets intake_declined_at on a declined row
- 099db8b fix(api): keep declined-duplicate relations in the snapshot (spec §5.2 M4)

## One line per finding

| Finding | Result | Commit | Test(s) |
|---|---|---|---|
| API I1 (intake after rollback) | FIXED, with one refinement (below) | e972f14 | archive `TestRollForwardAcceptsIntakeMovedDuringRollback`, `TestReconcileIntakeBulkThreshold` |
| API I2 = AppSec M1 (upload quota/rate) | FIXED | ca9ba16 (schema), 30dee4a, 9dad1df (README) | attachments `TestUploadQuotaConstants`, `TestUploadConcurrencyCap`, `TestUploadRateLimit`, `TestUploadUserQuota`, `TestUploadProjectQuota`, `TestUploadQuotaRecheckedUnderLock`, `TestDeletedTaskAttachmentsKeepUploader`; httpx `TestWindowLimiterRetryAfter` |
| API M1 (relations project index) | FIXED | ca9ba16 | dbq `TestListProjectRelationsUsesProjectIndex`; db `TestHardeningMigrationOnLiveData` |
| API M2 (Ditolak cursor + index) | FIXED | ca9ba16, 3c82e4f | intake `TestDeclinedListStableWhileRowsChange`, `TestDeclinedListPages`; dbq `TestListDeclinedIntakePlanUsesDeclinedIndex`; db `TestHardeningMigrationOnLiveData` |
| API M3 (/progress bounded) | FIXED | b51f77b | cycles `TestProgressReadsEndedCyclesOnce`, `TestProgressSummary` |
| API M4 (hub queue vs bulk) | FIXED (queue 1024 frames) | 70fa25e | realtime `TestSendQueueFitsBulkBursts`, `TestSlowConsumerClosedWith1013` |
| API M5 (personal views in archived project) | FIXED as a documented exception (spec allows; see below) | 4a32070 | views test extended (create, rename, delete of a personal view in an archived project; shared still 409) |
| API M6 (duplicated helpers) | FIXED | 6741377 | whole suite (pure refactor); ptrs `TestEqual` |
| API M7 (module memberships of deleted items) | FIXED | e972f14 | archive `TestModuleMembershipsOfDeletedItems` |
| API M8 (declined relations in snapshot) | LEAVE (kept, documented, pinned) — the ruling conflicts with spec §5.2 ruling M4 | ca9ba16 then reverted in 099db8b | relations `TestSnapshotRelationsKeepDeclinedDuplicate` |
| AppSec L1 (archive q) | FIXED | d2b6792 | archive `TestArchivedListRejectsInvalidQuery` |
| AppSec L2 (requester email loop) | FIXED | ca9ba16 (index), efcef96 | intake `TestCancelledEmailThrottledPerRecipient`; workflow `TestRecipientHash` |
| AppSec L3 (blob modes) | FIXED | efae8e0, 9dad1df | storage `TestDiskStorePrivateModes` |
| AppSec L4 (caps) | FIXED | 826340a | cycles `TestCyclesCappedPerProject`, modules `TestModulesCappedPerProject`, relations `TestRelationsCappedPerItem` |
| AppSec L5 (archive a whole column) | FIXED (refuse above 1000) | b84b526 | archive `TestArchiveClosedColumnCap` |
| AppSec Info I1–I3 | not actionable here (govulncheck not installed, needs network; I2/I3 informational) | – | – |

## Details

### Migration 0023 (`0023_fase2_hardening`)
Additive and reversible:
- `item_relations_project_idx`;
- `work_items.intake_declined_at` (backfilled from `updated_at` for declined rows), `CHECK (intake_state IS DISTINCT FROM 'declined' OR intake_declined_at IS NOT NULL)`, and the partial `work_items_declined_idx (project_id, intake_declined_at DESC, id DESC) WHERE intake_state='declined' AND deleted_at IS NULL`;
- `attachments_project_idx (project_id) INCLUDE (size_bytes)` and `attachments_uploader_idx (uploader_user_id, created_at) INCLUDE (size_bytes)`;
- `deleted_attachments.uploader_user_id/size_bytes/uploaded_at` (nullable) plus a partial index;
- `email_outbox_cancelled_to_idx (to_email, created_at) WHERE kind='cancelled'`.

The Fase 1.1 image never writes `intake_state`, attachments, or `deleted_attachments`, so rollback compatibility is unchanged. The up → down → up cycle on live rows is covered by `TestHardeningMigrationOnLiveData` (throwaway DB) and `TestMigrateUpDownUp`. `make sqlc` was run after each query change.

### I1: the refinement
The fix list says to accept "pending/snoozed requests whose status is no longer in a backlog/unstarted category". Taken literally, that would also accept requests that Fase 2 itself moved. Ruling F22b lets `ReassignStatus` (status delete) move an intake request into another *open* status (started/review) without touching `intake_state`. So the predicate is:
- pending/snoozed in awaiting_confirmation/done/cancelled: always accepted;
- pending/snoozed in started/review: accepted only when the item's latest `item_status_history` row is **not** `source='reassign'`;
- declined outside cancelled: always accepted (Fase 2 never moves one there).

The Fase 1.1 api writes history rows (`move`/`requester`/`auto_close`), so a rollback-era move is recognisable.

Each request is accepted where it stands:
- `intake_state = accepted`, with the snooze date and the decline key cleared;
- one version bump;
- activity `intake_accepted` labelled "Sistem";
- `item.created` through `BulkEmitter`, with `project.resync {"reason":"reconcile"}` above 100.

The status, any confirmation round and its emails stay as they are. The steps are wired into a new `archive.RollForward` (Reconcile + ReconcileIntake + the module-membership sweep). `RollForward` runs at start-up (`cmd/api` `reconcileArchive`) and at the start of every auto-archive round (`jobs`). The test uses the reviewer's rollback scenario: a request with a requester email moved to Menunggu Konfirmasi, one moved to In Progress, and a declined one moved back to Backlog. Untouched controls: a reassigned request, a waiting one, a declined one in Dibatalkan, and a deleted one. The run is idempotent.

**Not done (outside my files):** the one-line addition to spec §5.0.6 that the reviewer suggested. The deploy README rollback note is updated.

### I2 / AppSec M1: upload quotas
All values are in `api/internal/attachments/quota.go`. The Indonesian messages follow the existing style.

| Limit | Value | Answer |
|---|---|---|
| Uploads in flight per user | 3 | 429 `too_many_uploads` "Maksimal 3 unggahan berjalan bersamaan. Tunggu unggahan lain selesai." |
| Uploads per user | 30 per rolling 10 min | 429 `rate_limited` "Terlalu banyak unggahan. Coba lagi sebentar lagi." + `Retry-After` |
| Bytes per user | 2 GiB per rolling 24 h | 413 `quota_exceeded` "Batas unggahan Anda (2 GB per 24 jam) sudah tercapai. Coba lagi nanti." |
| Bytes per project | 20 GiB | 413 `project_quota_exceeded` "Penyimpanan lampiran proyek ini sudah penuh (maksimal 20 GB). Hapus lampiran yang tidak dipakai atau hubungi admin." |

- **Status code choice:** 413 matches the existing mapping, where every byte limit is 413 (`file_too_large`), count limits are 409, rates 429 and a full disk 507. The web shows `error.message` for any status.
- **What the user quota counts:** uploads deleted within the window still count, because their blobs stay on disk for the sweep's 24 h grace. Deleting a row therefore records uploader, size and upload time in `deleted_attachments` (single delete, task delete, and the sweep's safety net).
- **No TOCTOU:** the byte quotas are checked in the lock-free pre-check (declared Content-Length; refused before any byte is streamed) and again in `record`. In `record` they run under the project lock (which serialises the project's inserts) plus a per-uploader advisory lock, `0x706d_0012`, which serialises the user's inserts across projects. That lock is taken last and by nothing else, so the lock order stays project → item → (uploader).
- **Per process:** the concurrency and rate limits are counted per api process, which is stated in the README.
- **Rate limiter:** `httpx.RateLimiter` gained `NewWindowLimiter(limit, window)` and `Reserve` (which returns the retry delay); `Allow` keeps its behaviour.
- **Deploy README:**
  - a table of all upload limits;
  - a recommendation to put `uploads` on its own disk or partition, or a size-limited volume, with a bind-mount override example (owner 65532, mode 700) and how to move existing data;
  - an alternative of monitoring host disk;
  - the note that 14 daily full upload tarballs multiply its size (~15×);
  - blob modes 0600/0700.

  `~/doni/pm-app-deploy` was not touched.

### M2
The list is keyed on `(intake_declined_at, id)`: the moment of the decline, which nothing else rewrites. The next cursor's timestamp is read with `GetIntakeDeclinedAt` in the same repeatable-read transaction. The cursor format is unchanged (`<RFC3339Nano>,<id>`). Test fixtures that wrote `intake_state='declined'` by hand now also set `intake_declined_at`: intake, archive and search tests, and the 0017 migration test.

### M3
`cycles.ProgressCache` lives on the cycles handlers and is keyed by (cycle id, version). An ended cycle's answer is read at its last T, and history is only ever appended at the time of the write. So once now is more than 1 minute past T (a grace for DB/api clock skew), the answer is computed once per process and then served from memory. Only running or uncached cycles' history is read. Together with L4's 500-cycle cap, the cold read stays bounded. The test changes an ended cycle's history behind the api's back and shows that the cached answer stays while the running cycle follows.

### M4
`sendQueueSize` is now 1024 frames. A 100-item per-item bulk is about 203 frames (item event + `activity.created` + a few), so the queue holds 4+ such bursts. A replay at the high-water mark (512) plus one burst still fits. The queue is a slice that grows only while a consumer lags, and frames are shared between subscribers, so nothing is preallocated. `TestSendQueueFitsBulkBursts` pins this (RED at 256). `TestSlowConsumerClosedWith1013` now publishes 4000 frames.

### M5: spec allows, so kept and documented
Spec §5.9 gives personal views their own door: owner only, while they can view the project, no project lock. The web deliberately offers only "personal" in an archived project (`SaveViewDialog`: "Proyek ini diarsipkan: hanya tampilan pribadi yang bisa disimpan."). The reviewer's premise that the web hides "Simpan view" there is not what the code does. Rejecting personal views would break the web lane. So F32 does not cover them, and the exception is now documented on `mutation.RequireWrite` and `views.CreatePersonal`. The test pins create, rename and delete of a personal view in an archived project; shared views stay 409.

### M6
- `mutation.ErrItemNotFound()` replaces 9 local `itemNotFound` copies, plus an inline one in `relations/service.go`.
- `items.ErrInvalidStatus()` replaces 3 copies of `errInvalidStatus`.
- The new package `internal/ptrs` (`ptrs.Equal[T comparable]`) replaces `uuidPtrEq`/`strPtrEq`/`int16PtrEq` in items, modules and cycles.

### M7
- A new `modules.DeleteForItem` is registered as an `items.Hooks.OnDelete` step in `server.go`, next to relations. It runs silently, without events.
- `RollForward` deletes memberships left on items that are already soft-deleted (`DeleteDeletedItemsModuleMemberships`).

### M8: LEAVE
The controller's ruling ("the snapshot drops relations whose other end is a declined request") conflicts with spec §5.2 ruling M4. That ruling shows a Tandai-duplikat trail on the target task as "Punya duplikat: BIL-150 (ditolak di Intake)". The web reads relations only from the snapshot store and resolves the declined end via by-id lookup. `web/e2e/relations.spec.ts` ("an archived task link opens the panel from lookup") asserts that row after a page load.

I implemented the drop first (ca9ba16, with a RED/GREEN test). Then I found the spec ruling and the E2E, and reverted the query in 099db8b. The project index stays, and the choice is documented on the query and on `relations.LoadProjectAny`. A test pins that the declined duplicate stays.

The reviewer's cost concern (one lookup per declined end) is bounded by the web's batched by-id lookup per panel. There is no other invisible end: deleted ends were already excluded, and pending/snoozed requests travel in `snapshot.intake`.

### L2
`workflow.SendCancelled` takes a per-recipient advisory lock (`0x706d_0013`, taken last). It then counts the address's `cancelled` outbox rows of the last 24 h, across any item or project, case ignored (citext). From the 6th email the decline or cancel still succeeds, nothing is queued, and `slog.Warn` logs the item key and `recipient_hash` (the first 12 hex characters of the SHA-256 of the lower-cased address). No address is logged. Constants: `MaxCancelledPerRecipient = 5`, `CancelledThrottleWindow = 24h`. The partial index makes the count cheap. Both advisory keys are registered in `jobs/prune.go`.

### L4
- Caps: `cycles.MaxCycles = 500` and `modules.MaxModules = 500` per project; `relations.MaxPerItem = 100` per task, counting either end and checked for both tasks of a new relation.
- All three answer 422:
  - `too_many_cycles` "Maksimal 500 siklus per proyek. Hapus siklus lama yang tidak dipakai.";
  - `too_many_modules` "Maksimal 500 modul per proyek. Hapus modul lama yang tidak dipakai.";
  - `too_many_relations` "Maksimal 100 relasi per task."
- The counts run under the project lock that the inserts already take.

### L5
I chose refuse, consistent with the other bulk caps (which refuse rather than return a partial result). Batching was rejected: skipped parents with open sub-tasks would be re-locked on every click and could stall progress.
- `archive.MaxColumnArchive = 1000`. `CountArchivableInStatus` is read under the project lock, before any row is locked.
- More than 1000 → 422 `too_many`: "Kolom ini berisi lebih dari 1000 task. Arsipkan bertahap: nyalakan arsip otomatis di pengaturan proyek, atau arsipkan task satu per satu."
- At exactly 1000 the request goes through; measured 1.4 s on the dev host.

## Verification
- TDD: each behavioural fix had its test written first and seen RED:
  - archive q: 500 vs 422;
  - modes: 0644 vs 0600;
  - Ditolak cursor: page 2 repeated 50 rows;
  - queue: RED at 256;
  - quotas: 4 tests failed with the checks stubbed out, and the concurrency test hung without the cap;
  - caps: 3 tests failed with the caps raised;
  - column cap: 200 vs 422;
  - progress cache: failed with a nil cache;
  - M8 drop: RED before revert.

  New functions (`RollForward`, `ReconcileIntake`) were RED by not compiling.
- `make test-api` at 099db8b (final run, `go test ./... -count=1 -json`): 36 packages ok and 0 failed; 951 tests and subtests passed, 0 failed, 2 skipped (the opt-in benches). `go vet ./...` and `gofmt -l` are clean.
- E2E: one run under `flock … make e2e` at 099db8b, specs relations, intake, attachments, archive, cycles, modules and views: **33 passed (3.1 min)**. That includes the relations spec that pins the declined duplicate on the target panel. The servers were stopped after the run (the trap). The api on :8781 afterwards belongs to another lane's worktree (f2c), not this one.

## Concerns
1. **M8 deviates from the controller ruling** for the spec and E2E reasons above. If the controller still wants the drop, the web must change first: the target panel would lose "Punya duplikat … (ditolak di Intake)".
2. **I1 deviates slightly from the literal ruling** (the reassign exclusion), to keep ruling F22b intact. The spec §5.0.6 line is not added, because the spec is outside my files.
3. **The new CHECK `work_items_declined_at_check`** means any hand-written SQL that sets `intake_state='declined'` must also set `intake_declined_at`. Nothing outside the tests did; all fixtures are updated.
4. **Upload concurrency and rate limits are per api process** (in memory), like the existing search and login limiters. The byte quotas are DB-checked and global.
5. **`TestArchiveClosedColumnCap` archives 1000 real rows** (about 3 s), and `TestUploadRateLimit` does 31 uploads (about 2 s).

## Round 2 (fixwave-api-2.md; base 099db8b)

### Commits
- bb5c0ee fix(api): only accepted upload pre-checks use the rate budget
- fcf3e08 fix(api): bounded index-backed roll-forward sweeps; requester-mail throttle folds +tags, caps members, covers replies

Items 1–2 and 4–5 share one commit, because they share migration 0023 and the regenerated dbq. A split would leave a commit that does not build.

### One line per item
| # | Result | Commit | Test(s) |
|---|---|---|---|
| 1 Hourly sweeps scan all work_items | FIXED: 0023 (still unreleased) gains `work_items_intake_live_idx (project_id) WHERE deleted_at IS NULL AND intake_state IN ('pending','snoozed','declined')` and `work_items_deleted_idx (id) WHERE deleted_at IS NOT NULL`. `ListIntakeReconcileProjects` and `LockIntakeReconcileCandidates` read only live intake requests, at most 200 projects per call. The membership sweep starts from deleted items, takes at most 1000 rows per statement and at most 20 statements per call | fcf3e08 | dbq `TestListIntakeReconcileProjectsUsesIntakeIndex`, `TestDeleteDeletedItemsModuleMembershipsUsesDeletedIndex`; db `TestHardeningMigrationOnLiveData` (index list + down) |
| 2 Deadlock sweep vs DELETE module | FIXED: the sweep locks its victims in `(item_id, module_id)` order with `FOR UPDATE OF wm SKIP LOCKED`, so it never waits on a row lock and cannot form a cycle with the module delete. Deleting `work_item_modules` rows takes no lock on `modules`. A skipped row goes with the module, or with the next round | fcf3e08 | archive `TestModuleMembershipSweepBoundedAndSkipsLocked` (batch of 10 honoured; a row held by another tx is skipped within 5 s, then swept after release). Without SKIP LOCKED it blocks until the timeout (RED) |
| 3 Rate budget used by refusals | FIXED: `limiter.Reserve` runs after the pre-check passes. 404/409/413 refusals cost nothing; the concurrency slot is still taken first | bb5c0ee | attachments `TestUploadRateLimitCountsOnlyAcceptedPrechecks` (30× 404 + 30× 409, then a 201; RED: 429 at the 16th refusal) |
| 4 Throttle key `+tag` + per-actor cap | FIXED (details below) | fcf3e08 | workflow `TestMailKey`, `TestRecipientHash`; intake `TestCancelledEmailThrottleFoldsPlusTag`, `TestRequesterMailCappedPerActor` |
| 5 developer_reply throttled | FIXED: `SendDeveloperReply` goes through the same throttle (actor = the comment's author). When capped, nothing is minted or queued and the skip is logged; the comment is still saved (201, `to_requester` kept) | fcf3e08 | intake `TestDeveloperReplyThrottledPerRecipient`, `TestRequesterMailCappedPerActor` |

### Item 4 details
All values are in `api/internal/workflow/mailthrottle.go`: `MaxRequesterMailPerRecipient = 5`, `MaxRequesterMailPerActor = 20`, `RequesterMailWindow = 24h`, and the lock classes `0x706d_0013` (inbox) and `0x706d_0014` (actor), both registered in `jobs/prune.go`.

- **Inbox key:** `MailKey` lowercases the address and folds a `+tag` in the local part (`Sari+2@Kantor.id` → `sari@kantor.id`). The SQL count uses the same expression, `lower(regexp_replace(to_email::text, '\+[^@]*@', '@'))`, backed by the expression index `email_outbox_requester_key_idx (..., kind, created_at) WHERE kind IN ('cancelled','developer_reply')`. This replaces round 1's `email_outbox_cancelled_to_idx`.
- **Per-inbox cap:** counted per kind. That keeps round 1's "5 cancelled per inbox" exact and gives developer replies their own 5.
- **Per-actor cap:** counts the member's cancelled and developer_reply emails together, via the new `email_outbox.actor_user_id`. `mail.Message` gained `ActorUserID`; `SendCancelled` now takes the moving actor.
- **Not throttled:** system-triggered emails (no actor), and the normal-flow emails (awaiting_confirmation), which a busy developer closing many tickets must still send.
- **Lock order:** project → item → actor lock → inbox lock. Nothing else takes the two advisory locks.
- **Logs:** item key, kind, actor id and the inbox hash; never the address.

### Verification
- RED was seen for every item:
  - 3: 429 at the 16th refusal;
  - 4/5: all three intake tests failed with the per-actor cap raised, `MailKey` not folding, and the reply not throttled;
  - 2: blocks without SKIP LOCKED;
  - 1: the indexes did not exist.
- `make test-api` at fcf3e08: all packages ok. `go vet` and `gofmt` clean.
- E2E under the flock at fcf3e08 (intake, item-requester, requester, attachments, archive, modules, relations): **38 passed (3.7 min)**.

### Notes
- Migration 0023 was edited in place: it is unreleased, and I never applied it to `pm` or `pm_e2e` except through `make e2e`, which drops and recreates `pm_e2e` each run. A DB that already holds my round-1 0023 (only throwaway test DBs did) would need down/up; there is none outside tests.
- The E2E admin triggers only a handful of throttled emails per run, well under the per-actor cap of 20. If a future suite sends more than 20 cancels or replies as one user within one api run, the later emails would be skipped by design.

## Round 3 (fixwave-api-3.md; base fcf3e08)

### Commit
- 255dd02 fix(api): per-member requester-mail cap 100; a skipped email is visible on the comment and in activity

### One line per item
| # | Result | Commit | Test(s) |
|---|---|---|---|
| 1 Per-member cap 20 too low | FIXED: `MaxRequesterMailPerActor = 100` per 24 h (in `workflow/mailthrottle.go`). The per-inbox cap stays at 5 per kind | 255dd02 | intake `TestRequesterMailCappedPerActor`: seeds 99 earlier emails, the 100th is sent, the 101st skipped. RED at 20: the 100th was skipped |
| 2 Skipped email visible | FIXED, additive (see below) | 255dd02 | intake `TestDeveloperReplyThrottledPerRecipient`, `TestRequesterMailCappedPerActor`; db `TestHardeningMigrationOnLiveData` (column dropped on down). RED: the tests failed with the status and activity writes removed |
| 3 Non-ASCII `lower()` | ACCEPTED (LEAVE): Go `strings.ToLower` and Postgres `lower()` can differ for non-ASCII local parts. The effect is a key mismatch, which only undercounts that inbox (and makes its lock key differ). It never blocks an email it should not. Email addresses here are practically ASCII | – | – |

### Item 2 details
- **Reply:** `SendDeveloperReply` now returns `(queued bool, err error)`. When the throttle skips the email, `comments.Create` keeps the comment and sets the new column `comments.requester_email_skipped` (in unreleased 0023: `boolean NOT NULL DEFAULT false`, a constant default, so no rewrite, and the 1.1 image is unaffected).
- **Where it shows:** the comment DTO gets `requester_email_status: "skipped"`. That covers `GET /api/items/{id}` comments, the `comment.created` payload and the later `comment.updated` payloads. The `comment_added` activity data gets the same key. When the email was sent the key is absent (F3).
- **Cancel or decline:** when the email is skipped, the move still succeeds and the item gets the activity `requester_email_skipped` (actor null, label "Sistem", data `{"email_kind":"cancelled","reason":"daily_limit"}`).
- **Web notes:** documented in `web-notes.md` under "From the API fix wave", with the copy to show: "Email tidak dikirim (batas harian)" on the comment, and "Email ke pemohon tidak dikirim: batas harian tercapai." for the activity. The web lane has to render both. Today an unknown activity kind falls back to "Sistem mengubah task ini" (`lib/activity.ts` default), and the comment key is ignored.

### Verification
- `make test-api` at 255dd02: all packages ok. `go vet` and `gofmt` clean. This run happened before the controller's new rule; later `make test-api` runs go only under the e2e flock.
- E2E under the flock at 255dd02 (intake, item-requester, requester, item): **34 passed (2.9 min)**.

# ===== fixwave-web-report.md =====

# Fase 2 fix wave — web lane report

Worktree /home/probersama/doni/pm-app-wt/f2b, branch feat/fase-2-fixweb (from feat/fase-2 @514d9c8).
Implementer: Frontend Developer. No push, no stash, no branch switch, no subagents. `npm ci` run first.

## Findings (one line each)

| Finding | Result | Commit | Test |
|---|---|---|---|
| I1 sort toggle builds on rendered sort | FIXED | ba46767 | `src/components/list/ListSortControl.test.tsx` "a toggle right after a new sort composes on the sort last written…" (RED reproduced `-updated_at`, GREEN `-created_at`); `nextSortSearch` unit test |
| I2 snackbar hidden/closing the Intake sheet < 1280 | FIXED | 91c0613 | `Snackbar.test.tsx` "with a task sheet open the snackbar renders inside it: announced, and clicking it keeps the sheet open (I2)" + "a click on a snackbar outside an open dialog does not close it"; screenshot spec asserts Tutup keeps the sheet open at 390 and 1024 |
| Parked: snackbar focus re-check after replace | FIXED | 91c0613 | `Snackbar.test.tsx` "a focused Urungkan replaced by a snackbar without one leaves the new snackbar's clock running" |
| Parked: SnoozeMenu separator | FIXED | 202b14e | `src/components/intake/SnoozeMenu.test.tsx` (submenu rows `… 1 bulan lagi, sep, Pilih tanggal…`; phone group unchanged) |
| Parked: "?" hint with one-key off | FIXED | 2b3e417 | `CommandPalette.test.tsx` hideShortcutHints expects `[]` |
| Parked: palette commands for a DECLINED request | FIXED | a347299 | api check: `items.GateIntake` applies only to member moves and archive; PATCH, comments, requester and delete stay allowed on pending/snoozed/declined (api/internal/items/validate.go:96-107). So a declined request gets assign, assign-me, priority, labels, copy-link, delete; never status/cycle/archive. `CommandPalette.test.tsx` commands test (declined case) |
| Parked: whenFound cancellable | FIXED | 19ea979 | `src/lib/palette.test.ts` "whenFound: polls until found, gives up after its time, and stops when cancelled"; wired to unmount + pathname leaving both the start page and the board |
| M1 dead `relatedIds` | FIXED | 460728d | tsc/eslint (removed) |
| M2 dead `onSaved` on Cycle/ModuleDialog | FIXED | 460728d | tsc (removed; store gets the echo) |
| M3 dead `locked` path in Fields | FIXED | 460728d | `Fields.test.tsx` modules case now uses `disabled` |
| M4 duplicated resync copy / failure() | FIXED | ee0da43 | `src/lib/api.test.ts` "shared mutation copy"; one `RESYNC_MESSAGE` + `apiErrorText` in lib/api, old exports re-export |
| M5 duplicated "Hapus task?" dialog | FIXED | 67aee53 | `src/components/item/DeleteTaskDialog.test.tsx` |
| M6 one-shot iterators / palette memo never hits | FIXED | 305cfe5 | `CommandPalette.test.tsx` "local task search runs once per query…" (RED: 3 passes, GREEN: 1) |
| M7 N / "Buat task baru" in archived project | FIXED | a908220 | `CommandPalette.test.tsx` (archived project: no new-task); new `ShortcutsProvider.test.tsx` "N with nothing to create … leaves the open panel alone" (PaletteApi.offers) |
| M8 palette applies view differently | FIXED | fb7dc59 | new `useSavedViews.test.tsx` (pickViewOnPage: pushState, filter/layout/sort/sv, item kept; false when the page is not mounted) |
| M9 useCardMeta new Map every publish | FIXED | e78eab6 | `subtasks.test.ts` cardMeta returns `prev` when nothing changed; new map on a change or removal |
| M10 declined request: flicker + dead shortcuts | FIXED (rule: optimistic lookup update, not read-only — the api allows PATCH/delete on declined) | a347299 | `useItemPatch.test.tsx` "useItemPatch on a task the store does not hold" (RED: priority stayed `none`); palette finds the request via the same lookup entry |
| M11 cycle/module deleted elsewhere unmounts the panel | FIXED | 5a98662 | new `cycles/[id]/page.test.tsx` and `modules/[id]/page.test.tsx` (panel mounted once, draft kept, notice shown) |
| M12a trailing periods | PARTLY FIXED / rest LEAVE | 5a98662 | "Siklus/Modul tidak ditemukan." now end with a period like "Task tidak ditemukan.". LEAVE the "Gagal …" lines for the UI Designer pass (the review hands them over): the app's convention is one clause without a period ("Gagal mengarsipkan task", "Gagal menyimpan perubahan") and two sentences with periods ("Gagal menambah relasi. Coba lagi."), so they are consistent as they are |
| M12b burndown invalidation for every project | FIXED | 9139082 | new `useCycleData.test.tsx` (this project's cycle stale, another project's not) |
| M12c "Tugaskan ke saya" from rendered assignees | FIXED | a347299 | shares `latest()` (store, else lookup copy) with the A/L toggles; no direct unit test (ProjectScope has no harness), covered by reading + E2E palette/shortcuts |

## Notes per fix

- I1: `ListSortUpdate = ListSort | (latest => ListSort)`, `nextSortSearch(current, update)` and `listSortFromSearch` in ListView.tsx; the project page applies the update to `window.location.search`; cycle/module pages keep `useState` (its setter has the same shape). Header click toggles also use the updater.
- I2: `lib/snackbar` keeps a host stack; ItemPanel's modal sheet mounts `<SnackbarHost/>` (not the inline split view). The Snackbar portals into the latest host. After a move the empty `role=status` is shown for one frame (rAF) before the text, so it is announced. In a sheet it is centred in the sheet's width and lifted above the sticky intake bar (`[data-item-panel]:has([data-intake-bar=bottom])`). `keepOpenForSystemBar` also ignores `[data-snackbar]` and `[data-snackbar-part]` (the buttons carry the mark because Radix judges the click after the snackbar has closed and the button left the DOM — the click handler runs first). Radix checks "inside" on the React tree, so the exemption is what keeps the sheet open; being in the sheet's DOM is what removes the aria-hidden.
- Snackbar focus: an effect on `[id, host]` re-reads `document.activeElement` after the commit. Hover is still carried at render time: the box element is the same DOM node across replacements, so the pointer really is over it; a host move (new node) clears hover.
- M10/declined: `lib/lookup` gains `lookupItem` and `patchLookups`; `useItemPatch` reads the QueryClient through `QueryClientContext` (optional, some tests render fields without a provider), patches every lookup entry of an off-store item, merges the DTO on success (unless an echo already brought a newer version) and puts the patched fields back on failure.

## Tests

- vitest: 1619 passed (was 1601; +18 new/extended tests). `npx tsc --noEmit` clean; `npx eslint .` clean (0 problems).
- E2E (under the flock, `make e2e`):
  - affected specs views, intake, palette, shortcuts, item, cycles, modules, archive: 56 passed (5.0 m). views.spec.ts:273 (the I1 race) passes on this branch.
  - one full `make e2e` at the end: 183 passed (15.1 m), 0 failed, 0 flaky.

## Screenshots for the UI Designer

/tmp/claude-1000/s/113535846256/scratchpad/fixweb/:
- intake-snackbar-sheet-390-light.png, intake-snackbar-sheet-390-dark.png — "KEY dibuka lagi." inside the full-width sheet, above the sticky Terima/Tolak/⋯ bar.
- intake-snackbar-sheet-1024-light.png, intake-snackbar-sheet-1024-dark.png — the same at a laptop width: centred in the sheet (its own width), above the bar. The screenshot spec also clicked the snackbar's Tutup and asserted the sheet stays open.
- snooze-submenu-1280-light.png, snooze-submenu-1280-dark.png — separator between "1 bulan lagi" and "Pilih tanggal…".
- palette-shortcuts-off-1280-light.png, palette-shortcuts-off-1280-dark.png — no key hints, "Pintasan keyboard" included.

## Concerns

- The Tunda submenu's accessible name is "Tunda" (Radix sets aria-labelledby to its trigger, which wins over our aria-label "Tunda sampai…"). Pre-existing, harmless; noted because a locator by name "Tunda sampai…" finds nothing.
- The lift of the snackbar above the sheet's intake bar uses fixed offsets (5.25 rem + sysbar on phones, 4.75 rem from md) matched to the bar's current height; a taller bar would need the values revisited. UI Designer to confirm the placement.
- The palette's declined-request support and "Tugaskan ke saya" composing on the latest copy have no unit test of ProjectScope itself (no harness exists); the pieces underneath (commands, lookup patch) are tested.
- M12 "Gagal …" period consistency left to the UI Designer pass as the review suggests (see table).

## E2E specs

No committed change to web/e2e/* (the Test Automation Engineer owns them). A temporary screenshot spec (`e2e/zz-fixweb-shots.spec.ts`) was used under the lock and deleted afterwards, never committed.

## Round 2 (fixwave-web-2.md; branch feat/fase-2-fixweb from 9139082)

| Item | Result | Commit | Test |
|---|---|---|---|
| 1 Snackbar in a sheet: focus returns behind the modal | FIXED: with a host, `returnFocus` focuses the open panel's `[data-panel-heading]` | 6faee18 | `Snackbar.test.tsx` "a snackbar closed inside a sheet gives focus to the panel heading…" (RED, then GREEN) |
| 2 Palette fires an extra lookup GET when a task leaves the store | FIXED: `usePaletteTask` reads the panel's lookup entry through a disabled observer (`enabled: false`). The palette never fetches; the panel keeps its deleting/archiving guards | 35c6da5 | new `usePaletteTask.test.tsx`: the old logic made 1 GET (RED); now 0, and a declined copy of this project is still found |
| 3 patchLookups races | FIXED: a running lookup of the item is cancelled (and awaited) before the optimistic write, but only when one is fetching, so the common case stays synchronous. A module-level per-field sequence means a failed save undoes only fields no later save wrote. Saves still in flight are laid over a successful answer | 116b633 | `useItemPatch.test.tsx` "an older save that fails does not undo a newer one…" and "a lookup refetch in flight is cancelled before the optimistic write…" |
| 4 Lookup DTO merge → replace | FIXED: the answer replaces the copy (F3: an absent key stays absent); only the full item's `description` is kept | 116b633 | `useItemPatch.test.tsx` "the answer replaces the copy: a field the server cleared … is gone" |
| 5 Sheet width duplicated; palette Notice vs snackbar on phones | FIXED: `SHEET_WIDTH` in Dialog.tsx is used by the sheet and by the snackbar centred in it. `toastBottom(aboveSnackbar)` gives the snackbar and the Notice the same offsets (system bar, sheet intake bar). While a snackbar is shown, the Notice sits one snackbar height higher | 6faee18 | `Snackbar.test.tsx` (shared width, offsets), new `PaletteNotice.test.tsx` (moves up while a snackbar is shown, back down after). Screenshots in /tmp/claude-1000/s/113535846256/scratchpad/fixweb/r2/: sheet-snackbar-390-{light,dark}.png, sheet-snackbar-and-notice-390-{light,dark}.png. The temporary spec asserted the notice's bottom ≤ the snackbar's top |
| 6 Copy (period rule) | FIXED / LEAVE per line | 57e2308 | `relations.test.ts` copy test |

Item 6, one decision per line:
- lib/relations.ts:150 → "Gagal menghapus relasi. Coba lagi." (same shape as its sibling ADD_FAILED).
- lib/lookup.ts:81 "Gagal memuat task." → "Gagal memuat task". Its panel siblings ("Gagal memuat detail task", "Gagal menyimpan deskripsi") are one clause without a period. It already sits next to a "Coba lagi" button, so no ". Coba lagi." is added.
- lib/taskLink.ts:4 "Gagal menyalin tautan." → LEAVE. Its sibling in the same notice slot, "Tautan task disalin.", ends with a period.
- components/item/useItemDescription.ts:74 "Gagal memuat deskripsi." → "Gagal memuat deskripsi". Siblings: "Gagal menyimpan deskripsi", "Gagal memuat detail task".
- app/(app)/inbox/page.tsx:59 "Gagal memuat." and :88 "Gagal menandai dibaca." → LEAVE. The page's sibling "Terjadi kesalahan." ends with a period, and the "Muat lebih banyak" button right below is the retry.

Round 2 tests: vitest 1627 passed. tsc and eslint clean. E2E under the flock: intake, palette, item, relations, shortcuts and archive specs, 45 passed. One full `make e2e`: 183 passed, 0 failed, 0 flaky. No e2e file was changed or committed; the temporary screenshot spec was deleted. I ran no `make test-api` or other DB-heavy job outside the lock.

## Round 3 (fixwave-web-3.md, item 6 added after the round-2 re-review; branch feat/fase-2-fixweb from 6c1fd4a)

`npm ci` was not needed: package.json and package-lock.json did not change in the merge.

| Item | Result | Commit | Test |
|---|---|---|---|
| 1 Requester email skipped by the api | FIXED. A `to_requester` comment with `requester_email_status: "skipped"` shows "Email tidak dikirim (batas harian)" instead of "dikirim ke pemohon"; the key is optional on the Comment type (absent = sent, F3). Activity `comment_added` with skipped reads "X berkomentar untuk pemohon; emailnya tidak dikirim (batas harian)". New kind `requester_email_skipped` reads "Email ke pemohon tidak dikirim: batas harian tercapai." (web-notes copy), no longer "mengubah task ini" | 63cef4d | `Comments.test.tsx` (skipped vs sent reply); `activity.test.ts` (both lines; the kind is in the "covers every kind" list) |
| 2 Un-fixme views.spec:273 | FIXED: `test.fixme` → `test`; the comment now says the race is fixed (I1) | 08268ca | passed in the affected run and in the full run |
| 3 T38 test minors | FIXED. archive.spec: the clock starts at the archive call's answer and the bound is `< 1000`; on restore, `Date.now()` is taken right after `post()` returns (before `text()`). shortcuts.spec: the archived-task test now has a comment saying it proves a read-only task scope (link only), and it also checks Ctrl+K offers "Salin tautan task" and no write | 08268ca, 2db26aa | specs pass |
| 4 Ctrl+K on an archived task's panel | FIXED. `usePaletteTask` also takes an archived task of this project from the panel's lookup entry (cache only, no request of its own); `itemReadOnly` then leaves "Salin tautan task" as its only task command. "Salin tautan task" is the only task command that writes nothing | 2db26aa | `usePaletteTask.test.tsx` (archived copy found, another project's not, 0 fetches); `CommandPalette.test.tsx` (archived → copy-link only); shortcuts.spec E2E |
| 5 board.perf 200 ms idles | FIXED (replaced). The three `waitForTimeout(200)` became `idle(page)`: rAF, then `requestIdleCallback` with a 1 s timeout. That is the precondition the pauses stood for (no work from the step before overlapping the press), so what is measured is unchanged. Dev run: apply longest ≤ 71 ms, clear ≤ 65 ms, mounted 110 | 08268ca | board.perf.spec passed |
| 6 (re-review) PATCH order vs cancel wait | FIXED. The PATCH now leaves before any wait, so requests keep the order of the saves. After the cancel, the optimistic write lays every save still in flight over the copy, oldest first, so a delayed write never puts an older value on top | ce4b576 | `useItemPatch.test.tsx` "requests leave in the order of the saves, even while a lookup refetch is being cancelled" (RED: `["urgent","high"]`, now `["high","urgent"]`) |

E2E file changes (round 3 asks for them): web/e2e/views.spec.ts, archive.spec.ts, shortcuts.spec.ts, board.perf.spec.ts.

Round 3 tests: vitest 1631 passed. tsc and eslint (src and e2e) clean. E2E under the flock: views, archive, shortcuts, board.perf, palette, intake and item-requester specs, 53 passed. One full `make e2e`: 184 passed (the un-fixme'd test included), 0 failed, 0 flaky. `make test-api` was not run.

# ===== fixwave-ui-report.md =====

# Fase 2 closing fix pass — UI: report

Worktree `pm-app-wt/f2b`, branch `feat/fase-2-fixui` from `feat/fase-2` @08268ca. Not pushed. No subagents.
Screenshots: `/tmp/claude-1000/s/113535846256/scratchpad/ui-fix/` (`{theme}-{width}-{surface}.png`; light and dark; 390 = phone context with `isMobile`/`hasTouch`).
They come from a temporary spec (`web/e2e/zz-ui-fix.tmp.spec.ts`) that seeds its own projects (UI…, KS…). It ran under the lock and was deleted before the final state; it was not committed.

## Commits (on top of 08268ca)
| SHA | Subject |
|---|---|
| d5942f4 | fix(web): palette '>' with no matching command shows the no-match line; task/project keys in sans tabular-nums (UI final I1, M14) |
| 3442e90 | fix(web): a failed first snapshot on a Fase 2 tab keeps all project tabs, so the active one still shows (UI final M3) |
| 1ca1fdc | fix(web): Intake ≥ 1280 splits only with rows or an open panel; inline panel uses its full width; 'Lainnya' menu in the split bar; Ditolak placeholder (UI final I2, M9, M10, M11) |
| f700b97 | fix(web): one page title, load-failed, empty and skeleton form across Status, Arsip, Siklus, Modul; rounded status rows; 44 px metric switch; warning border on the ended-cycle banner (UI final M4–M8, M12, M13) |
| 206b0ee | fix(web): toolbar chips share the row with count and view switch; 'Cari task' placeholder; 'Penerima tugas' list column; 'Misalnya:' placeholder; lower-case skipped-email note (UI final M1, M2, M14) |
| 7271331 | fix(web): the cycle page says how many archived tasks the burndown also counts; a cycle filled after day 1 explains its flat ideal line (Reality Checker M1, M4) |
| 2e300f2 | build(web): next build type-checks the app only (tsconfig.build.json); tsc --noEmit still covers e2e specs and tests (Reality Checker M6) |
| fab1c97 | fix(web): the split bar's 'Lainnya' uses the buttons' text size (UI final M10) |

## Section 1: final-review-ui.md

- **I1 (palette `>` with no matching command): FIXED.** Commit d5942f4. `CommandPalette.tsx`: the "Tidak ada yang cocok dengan "{q}"." line also shows at the top level in commands-only mode (`(level !== null ? level !== "archive" : commandsOnly) && flat.length === 0`). TDD: vitest `'>' with no matching command shows the visible no-match line, not an empty box`; RED: `expected [] to equal [ 'Tidak ada yang cocok dengan "zzz".' ]`; GREEN 16/16. Screenshots: `{light,dark}-{1440,1024,390}-palette-commands-nomatch.png`.
- **I2 (Intake ≥ 1280 empty state uses only the left column): FIXED.** Commit 1ca1fdc. `intake/page.tsx`: `split = wide && (shown.length > 0 || panel !== null)` gates both the grid and the right column. An empty, failed or filtered-out list now uses the full width, as at 1024. I used `panel !== null` rather than the review's `itemKey`, because `panel` is null until the snapshot loads, so a `?item=` URL during loading does not open an empty right column. TDD: E2E `intake.spec.ts` "1440px: the empty state spans the full width (no empty right column); a request brings the split back". RED log `ui-fix/e2e-i2-red.log` (`Expected: > 1134, Received: 520.92`); GREEN in `e2e-shots-1.log` and the full run. Screenshots: `{light,dark}-{1440,1024}-empty-intake.png`, `*-empty-intake-snoozed.png`, `*-1440-intake.png`.
- **M1 (search placeholder cut off): FIXED.** Commit 206b0ee. Placeholder `Cari ${noun}` ("Cari task" / "Cari permintaan") in `FilterBar.tsx` and `FilterSheet.tsx`; aria-label unchanged. Screenshots: `*-board-filtered.png` (390 to 1440), `*-1440-intake.png` ("Cari permintaan").
- **M2 (toolbar takes three lines at 768–1440): FIXED, with one limit.** Commit 206b0ee. `FilterBar.tsx`: the chips now sit in the same flex-wrap row as the controls (`order-[9]`), before the count and the view switch (`order-last ml-auto`). The separate chips row is gone, so line 2 is "chips … count | switch". At 1280 and 1440 the toolbar is now two lines (`light-1440-board-filtered.png`, `light-1280-board-filtered.png`). Limit: at 768 and 1024, three long chips (≈ 437 px) plus the count and switch (≈ 320 px) are wider than the content area, so the count still wraps (`light-1024-board-filtered.png`, `light-768-board-filtered.png`). With one or two chips it fits on one line. The vitest assertion moved from "the count is on the first row" to "chips and count share the first row, chips `order-[9]`, count `order-last`".
- **M3 (failed snapshot leaves only the "Task" tab): FIXED.** Commit 3442e90. `tabRowFor(state, seg)`: `status === "error"` on a Fase 2 tab (`activeTab(pathname)` neither `""` nor null) returns `"all"`; `forbidden` stays Task-only. `ProjectHeader` passes `activeTab(pathname)`. TDD: vitest `tabRowFor: a failed first snapshot on a Fase 2 tab keeps all tabs…`; RED `expected 'task' to be 'all'`; GREEN 13/13. Screenshots: `{light,dark}-1024-fail-{cycles,modules,intake}.png`, `dark-390-fail-*.png` (the active tab is underlined).
- **M4 (status list corners not rounded): FIXED.** Commit f700b97. `first:rounded-t-card last:rounded-b-card` on the editable row (`StatusRow` li) and the read-only li. No `overflow-hidden` on the ul. Screenshots: `{light,dark}-{1440,390}-status-list-corners.png`, `*-settings-statuses.png`.
- **M5 (page titles differ): FIXED.** Commit f700b97. Siklus and Modul use the Arsip/Intake form: `h2 flex items-center gap-2 text-lg font-bold` with a `size-5 text-muted` icon (`CalendarRange` / `Boxes`). The title row also shows when the list is empty (the create button stays in the empty card) and when loading fails. Screenshots: `*-{1440,1024,390}-cycles.png`, `*-modules.png`, `*-empty-cycles.png`, `*-empty-modules.png`.
- **M6 (five load-failed styles): FIXED.** Commit f700b97 (component added in 1ca1fdc). New `components/ui/LoadFailed.tsx`: `role="alert"`, a card, `font-semibold text-text`, and a secondary "Coba lagi" Button with `loading`. It is used on the Siklus and Modul lists and detail pages (instead of `CycleNotice` with a primary button), Arsip, Intake and Status. Lampiran and the chart stay inline, as the review allows. `CycleNotice` remains for "belum tersedia" and "tidak ditemukan". Screenshots: `{light,dark}-1024-fail-{cycles,modules,intake,cycles-detail-…,archive,statuses}.png`, `dark-390-fail-*.png`.
- **M7 (empty states differ): FIXED.** Commit f700b97. The Arsip empty and no-match states use the Intake pattern: dashed border, `Archive` icon `size-6 text-muted`, `text-muted`. Screenshots: `{light,dark}-{1440,1024,390}-empty-archive.png`.
- **M8 (skeleton colour): FIXED.** Commits 1ca1fdc (Intake) and f700b97 (Arsip). `bg-border` → `bg-muted/20`. Screenshots: `{light,dark}-1024-loading-archive.png`, `*-loading-intake.png`, `dark-390-loading-*.png`.
- **M9 (inline panel wastes 56 px): FIXED.** Commit 1ca1fdc. `ItemPanel.tsx`: the body drops `md:pr-14` only when the top intake bar is actually shown (`intakeBar?.placement === "top" && intakeBar.node`). With no bar (archived project, or a request accepted while open) the × still sits over the header, so the padding stays. `IntakeActionBar.tsx` top: `-mr-14` → `-mx-6`. Deviation: I kept `pr-16` instead of the review's `pr-6`, because the panel's × is `absolute right-3 top-3` over the bar, and `pr-6` would let a wrapped bar run under it. Screenshots: `{light,dark}-{1280,1440}-intake-panel.png` (fields span the width; the header ⋯ lines up under the ×).
- **M10 (two adjacent ⋯ menus): FIXED.** Commits 1ca1fdc and fab1c97. In the split view the bar's trigger reads "Lainnya" plus a `ChevronDown`, in the buttons' text size. Its accessible name is now "Lainnya: tandai duplikat atau tunda {key}", so it starts with the visible text (WCAG 2.5.3); `intake.spec.ts` was updated to match. The sheet's sticky bottom bar (< 1280 and phone) keeps the ⋯ that spec §5.5 names ("· ⋯ (Tandai duplikat, Tunda)"); it sits far from the header ⋯. Screenshots: `*-{1280,1440}-intake-panel.png`, `*-intake-more.png`, `*-{1024,390}-intake-sheet.png`.
- **M11 (wrong right-hand placeholder on Ditolak): FIXED.** Commit 1ca1fdc. On the `declined` tab: "Pilih permintaan untuk melihat detailnya." Screenshots: `{light,dark}-{1440,1280}-intake-declined.png`.
- **M12 (metric switch 40 px on phone): FIXED.** Commit f700b97. `min-h-11 md:min-h-8`. Screenshots: `{light,dark}-390-cycle-detail.png`.
- **M13 (ended-cycle banner border): FIXED.** Commit f700b97. `CarryOverBanner.tsx` uses `border-warning-fg/30`. Screenshots: `{light,dark}-{1440,1024,390}-cycle-ended.png`.
- **M14 (copy and type): FIXED.**
  - Palette keys use `font-semibold tabular-nums`, not `font-mono` (d5942f4); see `*-1440-palette-task-keys.png`.
  - The List column reads "Penerima tugas" (206b0ee). That is the spec's assignee term in lists: §5.4 filter "Penerima tugas", plus the panel field and filters. "Penanggung jawab" now means only a module lead (§5.8). See `*-1440-list.png`.
  - The ModuleDialog placeholder reads "Misalnya: Pembayaran" (206b0ee); see `*-1440-module-dialog.png`.
- **Extra (fix list): Comments "email tidak dikirim (batas harian)" in lower case: FIXED.** Commit 206b0ee, with `Comments.test.tsx` updated. Screenshot: `{light,dark}-1440-comment-email-skipped.png`. The api's daily-limit skip cannot be reached in E2E, so the item GET was rewritten in the browser to mark the comment `to_requester` and `skipped`; the rendering is real.
- **Extra (not photographed before):** attachments at 390 with the section expanded: `{light,dark}-390-attachments.png`, `*-390-lightbox.png`, `*-390-attachment-menu.png`, `*-390-attachment-delete-dialog.png`. The Status delete "pindahkan" variant: `{light,dark}-{1440,390}-status-delete-move.png` ("1 task akan dipindah ke:" + select + "Hapus dan pindahkan").

## Section 2: Reality Checker minors

- **RC M1 (cycle page "Task · 122" vs burndown 144): FIXED.** Commit 7271331. Spec §5.7 says archived items still count in their cycle, so the counts stay as they are and the page explains the gap. Below the "Task · N" heading, a muted line reads "{N} task lain di siklus ini sudah diarsipkan. Task arsip tetap dihitung di burndown." followed by a "Lihat Arsip" link.
  - N = the burndown's `current.scope` in `metric=count` minus the listed tasks. That is one extra cached `GET /burndown?metric=count`, which `useCycleInvalidation` invalidates like the others.
  - The line is never shown for an ended cycle. Its `current` is the last day's state, and carry-over moves tasks out after that, so the difference would not be the archive.
  - TDD: vitest `archivedInCycleText` and page test "Reality Checker M1/M4…". RED: `archivedInCycleText is not a function`, and the page test failed with the text missing. GREEN 9/9. The E2E check in the temp spec asserts the line on a real cycle with one archived task.
  - Screenshots: `{light,dark}-{1440,1024,390}-cycle-archived-note.png` and `*-cycle-detail.png`.
- **RC M4 (ideal line at 0 when tasks join after day 1): FIXED as a note; the algorithm is LEFT unchanged.** Commit 7271331.
  - Why the line stays: the spec §5.7 Ruling says "Garis ideal mulai dari cakupan di akhir hari pertama", and `ideal(i) = scope(hari 0) × …`. Starting it from the first non-zero or the maximum scope would contradict that ruling. The fix list says to follow the spec in that case, and the Reality Checker's own suggestion was a note. F27 covers category state, not the ideal line.
  - What changed: under the chart, "Garis ideal dihitung dari task yang ada di akhir hari pertama." appears only when day 0's scope is 0 and a later day's scope is above 0 (`idealNote` in `burndownGeometry.ts`).
  - Tests: unit tests on `idealNote` (including the all-zero and normal cases), the page test, and the E2E check in the temp spec.
  - Screenshots: `*-{1440,1024,390}-cycle-detail.png`.
  - If the owner wants the line itself to change, that needs a ruling change plus an api change in Go `cycles` burndown and its tests.
- **RC M6 (`next build` type-checks e2e specs): FIXED.** Commit 2e300f2. New `web/tsconfig.build.json` extends `tsconfig.json` and excludes `e2e`, `**/*.test.ts(x)`, `playwright.config.ts` and `vitest.config.mts`, all of which import devDependencies. `next.config.ts` sets `typescript: { tsconfigPath: "tsconfig.build.json" }`. `tsconfig.json` is unchanged, so `npx tsc --noEmit` still checks the specs and tests.
  - Proof: a temporary `e2e/zz-typeerr.tmp.ts` (a missing module import plus a string assigned to a number). `npx tsc --noEmit` reported both errors (TS2307, TS2322). `npx next build` under the lock printed "Running TypeScript … Finished TypeScript", then succeeded (exit 0). Log: `ui-fix/next-build.log`. The temp file was removed afterwards.
  - Docker: `.dockerignore` already drops `e2e`, and `COPY . .` brings the new tsconfig.
  - `next build` did not rewrite either tsconfig.
- **RC M2, M3, M5:** accepted without change by the controller (Section 2).

## Tests
- `make test-web` (vitest): **112 files, 1636/1636** (base 1631 + 5 new).
- `npx tsc --noEmit`: clean. `npx eslint src e2e`: clean.
- E2E: affected specs ran during the work (`intake.spec.ts` 7/7 including the new I2 test; the temp screenshot spec 7/7).
- One full `make e2e` (dev server, under the lock, after all 8 commits): **192 passed, 0 failed, 0 flaky** (20.4 min), exit 0. That is the 184 existing tests, the new I2 test, and 7 tests from the temporary screenshot spec, which also asserts the RC M1/M4 lines on a real cycle. Log: `ui-fix/e2e-full.log`. The temp spec was deleted afterwards and `git status` is clean.

## Self-review and concerns
- M2 at 768–1024 with three long chips still wraps the count to a third line (see above). The case the review described, count and switch alone on a line at 1280 and 1440, is fixed.
- M9 keeps `pr-16` on the top bar (justified above); the review's exact class was `pr-6`.
- M10 keeps ⋯ in the sheet's bottom bar, as spec §5.5 says; "Lainnya ▾" appears only in the split view where the two menus sat side by side. Its accessible name changed to "Lainnya: tandai duplikat atau tunda {key}"; the E2E spec was updated.
- RC M1 adds one `GET /burndown?metric=count` per open cycle page (not for ended cycles). It is cached and invalidated like the chart's.
- RC M4: the line itself is not changed (spec ruling); only a note was added.
- Nothing was pushed. The dev DB `pm` and containers other than pm-app-dev were not touched; E2E runs and the `next build` ran only under the flock lock.

## Round 2 (fixwave-ui-2.md: the five Code Reviewer Minors), on top of fab1c97

| SHA | Subject |
|---|---|
| f01da4a | fix(web): a snapshot in error keeps all project tabs on every project route (round 2: 1) |
| 86611fb | fix(web): the archived note waits for a settled count, and reuses the chart's default answer when it is in tasks (round 2: 2, 3) |
| fbb6542 | fix(web): Intake keeps the split while Ditolak loads (round 2: 4) |
| c128166 | build: make test-web also runs tsc --noEmit, which covers the e2e specs and tests next build skips (round 2: 5) |

- **1. Tabs while the snapshot is in error: FIXED.** Commit f01da4a. `tabRowFor` returns `"all"` for `status === "error"` on every project route; `forbidden` stays Task only. The round 1 `seg` parameter is gone, and `ProjectHeader` calls `tabRowFor(state)`. TDD: vitest "tabRowFor: while the snapshot is in error every project route keeps all tabs…"; RED `expected 'task' to be 'all'`; GREEN 13/13.
- **2. Archived note only from a settled answer: FIXED.** Commit 86611fb. The note shows only when the count is `settled`, meaning `!isFetching && !isPlaceholderData` on the query that supplies it. TDD: the page test now first renders with `settled: false` and expects no note. RED: the note was shown; GREEN.
- **3. No duplicate fetch when the default metric is count: FIXED.** Commit 86611fb. New hook `useCycleCount` in `useCycleData.ts`. It reads the chart's default query (the same key, so one request) and asks `?metric=count` only when that answer is in points. TDD: two vitest tests.
  - A default answer in count makes exactly one request, `/api/cycles/c1/burndown`, and settles at 7.
  - A default answer in points makes two requests, the default then `?metric=count`, and never returns the points scope.
  - RED: `useCycleCount is not a function`; GREEN.
- **4. Ditolak loading keeps the split: FIXED.** Commit fbb6542. `split = wide && (shown.length > 0 || panel !== null || (tab === "declined" && declined.isPending))`. The test is an extension of the I2 E2E test in `intake.spec.ts`. It holds back `intake?state=declined`; while the skeleton shows, the right-hand placeholder "Pilih permintaan untuk melihat detailnya." is visible and the list is less than half the width. Once the answer arrives, "Belum ada yang ditolak." takes the full width. RED (with the line temporarily reverted): `toBeVisible() … element(s) not found` (`ui-fix/e2e-r2-red.log`); GREEN.
- **5. `make test-web` also type-checks: FIXED.** Commit c128166. `cd web && npm test && npx tsc --noEmit`, green: 1638/1638 and tsc clean in 14.9 s wall time.

Tests (round 2):
- `make test-web`: 112 files, 1638/1638, plus tsc clean.
- `npx eslint src e2e`: clean.
- `make e2e PW_ARGS='cycles.spec.ts intake.spec.ts'` under the lock: 11 passed, exit 0 (`ui-fix/e2e-r2.log`). No full run, as allowed.
- `git status` is clean.

### Round 2 follow-ups (re-review), on top of c128166

| SHA | Subject |
|---|---|
| 70ba384 | fix(web): Ditolak splits only while its list is in flight (isLoading); a failed snapshot shows the load-failed card on every tab (round 2 follow-up: 1) |
| 6982aa0 | fix(web): the archived note keeps the last settled count during a refetch (round 2 follow-up: 2) |

- **1. Ditolak `isPending` on a disabled query: FIXED.**
  - The split now uses `declined.isLoading`, which is `isPending && isFetching`. A disabled query (no snapshot yet, a failed snapshot, or api 1.1) no longer opens an empty "Pilih permintaan…" column.
  - On Ditolak, a failed snapshot also showed a skeleton forever: the Ditolak list never starts without the snapshot, so it never errored. Every tab now shows the LoadFailed card in that case, and its "Coba lagi" retries the snapshot (`retryProject`).
  - TDD: E2E `intake.spec.ts` "1440px: Ditolak with a failed snapshot shows 'Intake tidak bisa dimuat.' at full width, without the split". It checks the card, the absence of the placeholder, the full width, and that Coba lagi leads to "Belum ada yang ditolak." RED: `getByRole('alert').filter({ hasText: 'Intake tidak bisa dimuat.' })` not found after 30 s (`ui-fix/e2e-r3-red.log`). GREEN.
- **2. Archived note blinking during refetches: FIXED.**
  - `useCycleCount` keeps the last settled count of the same cycle (state derived during render) and returns it as settled while a refetch or a placeholder is in flight. Only the very first answer is waited for.
  - TDD: vitest "useCycleCount keeps the last settled count while a refetch runs…". It holds back the second answer and expects every render during the refetch to be `{scope: 7, settled: true}`, then 8. RED: `expected [ { scope: 7, settled: false } ] to deeply equal [ { scope: 7, settled: true } ]`. GREEN.

Tests:
- `make test-web`: 112 files, 1639/1639, plus tsc clean.
- `eslint src e2e`: clean.
- `make e2e PW_ARGS='cycles.spec.ts intake.spec.ts'` under the flock: 12 passed, exit 0 (`ui-fix/e2e-r3.log`).
- `git status` is clean.

### Round 2 follow-up 3 (re-review regression), on top of 6982aa0

| SHA | Subject |
|---|---|
| 01617e7 | fix(web): the held archived count shows only while the cycle's list has the length it had when it settled (round 2 follow-up: 3) |

- **Held count vs a shrunk list: FIXED.** `useCycleCount(cycleId, today, enabled, listed)` now keeps `{scope, listed}` from the last settled answer and returns the held scope only while `listed` equals the current list length (`inCycle.size`, passed by the cycle page). If a task leaves the cycle, the list shrinks before the burndown answer arrives; the hook then returns nothing until the answer settles, so no false "1 task lain … diarsipkan" appears.
- TDD (vitest, `useCycleData.test.tsx`):
  - "useCycleCount drops the held count when the list changed since it settled…": RED `expected { scope: 3, settled: true } to deeply equal { scope: null, settled: false }`; GREEN.
  - The existing test "…keeps the last settled count while a refetch runs…" (list unchanged, so the note stays) still passes.
- Tests:
  - `make test-web`: 112 files, 1640/1640, plus tsc clean.
  - `eslint src e2e`: clean.
  - `make e2e PW_ARGS='cycles.spec.ts'` under the flock: 4 passed, exit 0 (`ui-fix/e2e-r4.log`).
  - `git status` is clean.

### Round 2 follow-up 4 (settle window), on top of 01617e7

| SHA | Subject |
|---|---|
| a60408d | fix(web): the archived count is recorded with the list length at the moment its answer arrived, so the settle window never shows a false number (round 2 follow-up: 4) |

- **Settle window: FIXED.** `useCycleCount` records an answer only when it is new (`dataUpdatedAt` changed), not a placeholder, and not being refetched, together with the list length at that moment. It returns a count, fresh or held, only while that recorded length equals the current list length. A task leaving the cycle therefore shows nothing through the ~400 ms settle window and the refetch, and the right count once the new answer arrives. A refetch with the list unchanged still keeps the note.
- TDD (vitest): "useCycleCount, in the real order: the list shrinks, the settle window, the refetch, the answer: never a false count". It replaces the follow-up 3 test.
  - Setup: 4 in scope and 3 listed, then the list drops to 2 with no fetch yet.
  - Expected: nothing; then nothing during the held refetch; then 3.
  - RED at step 1: `expected { scope: 4, settled: true } to deeply equal { scope: null, settled: false }`. GREEN.
  - The unchanged-list refetch test still passes.
- Tests:
  - `make test-web`: 112 files, 1640/1640, plus tsc clean.
  - `eslint src e2e`: clean.
  - cycles spec under the flock: 4 passed, exit 0 (`ui-fix/e2e-r5.log`).
  - `git status` is clean.

