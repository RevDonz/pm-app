-- Item archive (spec §5.3). Every writer runs after the project lock
-- (mutation.RequireWrite or the job's project lock), then the item lock.

-- name: SetItemArchived :one
-- The caller holds the item lock and has checked it is live, closed and not
-- archived; the guards make a misuse fail (no rows) instead of re-archiving.
-- archived_at is returned so a bulk caller can build the after DTO without a
-- reload (the UPDATE changes nothing else: updated_at = archived_at).
UPDATE work_items SET archived_at = now(), version = version + 1, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NULL
RETURNING version, archived_at;

-- name: SetItemsArchivedAt :execrows
-- Imported tasks that were archived at their source (archive.ArchiveImported):
-- archived_at is the original time (the arrays run in parallel). The guards
-- keep the archive invariant (live, not archived, a board item or accepted
-- request, closed category: Reconcile restores an archived open item); an
-- item failing one is not updated, so fewer rows than ids come back.
-- archived_at is clamped to [created_at, now()]. The
-- status check sits in the CTE: only MoveItemStatus may name status_id in
-- an UPDATE of work_items (TestOnlyMoveItemStatusWritesStatusID).
WITH target AS (
    SELECT w.id, a.at
    FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS id, unnest(sqlc.arg(ats)::timestamptz[]) AS at) a
    JOIN work_items w ON w.id = a.id
    JOIN statuses s ON s.id = w.status_id
    WHERE w.deleted_at IS NULL AND w.archived_at IS NULL
      AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
      AND s.category = ANY(sqlc.arg(categories)::text[])
    ORDER BY w.id
    FOR UPDATE OF w
)
UPDATE work_items w
SET archived_at = LEAST(GREATEST(t.at, w.created_at), now()), version = w.version + 1, updated_at = now()
FROM target t
WHERE w.id = t.id;

-- name: SetItemUnarchived :one
-- unarchived_at restarts the auto-archive clock (Ruling B2). updated_at is
-- returned so a bulk caller (Reconcile) can build the after DTO without a
-- reload (the UPDATE changes nothing else the DTO carries).
UPDATE work_items SET archived_at = NULL, unarchived_at = now(), version = version + 1, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NOT NULL
RETURNING version, updated_at;

-- name: ListArchivedItems :many
-- One page of the archive page, newest archive first, keyset on
-- (archived_at, id). pattern is NULL (no search) or an ILIKE pattern whose
-- wildcards the caller escaped; it matches the key ("BIL-142") or the title.
-- The lean column list of items.Row (struct conversion). The caller checked
-- the project with projects.Require (the request principal: owner
-- visibility, then a token's project boundary).
SELECT w.id, w.project_id, w.number, w.type, w.title, (w.description_text <> '')::boolean AS has_description, w.description_rev,
       w.status_id, w.priority, w.sort_key, w.due_date, w.created_by, w.requester_name, w.requester_email, w.completion_note,
       w.bug_severity, w.bug_app_version, w.bug_environment, w.bug_steps, w.version, w.created_at, w.updated_at,
       w.archived_at, w.unarchived_at, w.intake_state, w.intake_snoozed_until,
       w.start_date, w.estimate_points, w.parent_id, w.cycle_id
FROM work_items w JOIN projects p ON p.id = w.project_id
WHERE w.project_id = sqlc.arg(project_id) AND w.deleted_at IS NULL AND w.archived_at IS NOT NULL
  AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
  AND (sqlc.narg(pattern)::text IS NULL
       OR (p.key || '-' || w.number::text) ILIKE sqlc.narg(pattern)::text
       OR w.title ILIKE sqlc.narg(pattern)::text)
  AND (sqlc.narg(cursor_at)::timestamptz IS NULL
       OR (w.archived_at, w.id) < (sqlc.narg(cursor_at)::timestamptz, sqlc.narg(cursor_id)::uuid))
ORDER BY w.archived_at DESC, w.id DESC
LIMIT sqlc.arg(lim);

-- name: LockArchivableInStatus :many
-- "Arsipkan semua di kolom": the ON_BOARD items of one status (intake
-- requests, e.g. declined ones in a cancelled status, are never archivable:
-- Ruling B1), locked in id order (lock order: project, then items by id).
-- Lean columns of items.Row.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE project_id = $1 AND status_id = $2
  AND deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')
ORDER BY id
FOR UPDATE;

-- name: ListSubtaskCategories :many
-- The status categories of the live, unarchived sub-tasks of the given
-- parents; archive.openSubtaskParents applies projects.IsNotClosedCategory in Go
-- (Ruling B3: a parent with an open sub-task cannot be archived). The caller
-- holds the project lock, so no sub-task changes status meanwhile.
SELECT w.parent_id::uuid AS parent_id, s.category
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.parent_id = ANY(sqlc.arg(parent_ids)::uuid[]) AND w.deleted_at IS NULL AND w.archived_at IS NULL;

-- name: ListAutoArchiveProjects :many
-- The projects the hourly auto-archive round visits: not archived, with
-- auto_archive_days set. Read without a lock; AutoArchive re-reads both
-- columns under the project lock (LockAutoArchiveProject).
SELECT id FROM projects
WHERE archived_at IS NULL AND auto_archive_days IS NOT NULL
ORDER BY id;

-- name: LockAutoArchiveProject :one
-- The project lock of one auto-archive transaction (the same row lock as
-- LockProject, so it serialises with every member mutation), with the
-- setting as it is now: an admin may have turned it off, or archived the
-- project, since ListAutoArchiveProjects.
SELECT auto_archive_days, (archived_at IS NOT NULL)::boolean AS archived
FROM projects WHERE id = $1 FOR NO KEY UPDATE;

-- name: LockAutoArchiveCandidates :many
-- At most lim items auto-archive takes in one project, locked in id order
-- (lock order: project, then items by id). Lean columns of items.Row. The
-- caller holds the project lock: every writer of status_id, archived_at,
-- intake_state, parent_id and the history takes it first. Eligible:
--   - live, unarchived, ON_BOARD (intake requests never: Ruling B1 / F22a);
--   - in a status whose category is one of categories (done, cancelled: the
--     closedCategories of archive.Closed);
--   - clock older than cutoff (computed in Go, WIB, §3). The clock (Ruling
--     B2) is the later of the last status change and the last restore.
--     History rows of source 'reassign' (a status delete moving items
--     done→done) are not a change of the item and do not restart it. An
--     item without a history row (0008 backfilled every item) counts from
--     created_at. max(h.at) reads item_status_history_item_at_idx;
--   - not a parent with an open sub-task (Ruling B3/F23): a live, unarchived
--     child whose category is not one of categories. Since every category
--     outside done/cancelled is "not closed", this is exactly
--     projects.IsNotClosedCategory (and ListSubtaskCategories +
--     openSubtaskParents for manual archive): change them together.
-- CountAutoArchiveBlockedParents counts the parents this last rule leaves.
SELECT w.id, w.project_id, w.number, w.type, w.title, (w.description_text <> '')::boolean AS has_description, w.description_rev,
       w.status_id, w.priority, w.sort_key, w.due_date, w.created_by, w.requester_name, w.requester_email, w.completion_note,
       w.bug_severity, w.bug_app_version, w.bug_environment, w.bug_steps, w.version, w.created_at, w.updated_at,
       w.archived_at, w.unarchived_at, w.intake_state, w.intake_snoozed_until,
       w.start_date, w.estimate_points, w.parent_id, w.cycle_id
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.project_id = sqlc.arg(project_id)
  AND w.deleted_at IS NULL AND w.archived_at IS NULL
  AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
  AND s.category = ANY(sqlc.arg(categories)::text[])
  AND greatest(
        COALESCE((SELECT max(h.at) FROM item_status_history h WHERE h.item_id = w.id AND h.source <> 'reassign'), w.created_at),
        w.unarchived_at) < sqlc.arg(cutoff)::timestamptz
  AND NOT EXISTS (
        SELECT 1 FROM work_items c JOIN statuses cs ON cs.id = c.status_id
        WHERE c.parent_id = w.id AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND NOT (cs.category = ANY(sqlc.arg(categories)::text[])))
ORDER BY w.id
LIMIT sqlc.arg(lim)
FOR UPDATE OF w;

-- name: CountAutoArchiveBlockedParents :one
-- The items LockAutoArchiveCandidates would take but for an open sub-task
-- (the same predicates, with the last one inverted): the "skipped" count.
SELECT count(*)::int AS n
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.project_id = sqlc.arg(project_id)
  AND w.deleted_at IS NULL AND w.archived_at IS NULL
  AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
  AND s.category = ANY(sqlc.arg(categories)::text[])
  AND greatest(
        COALESCE((SELECT max(h.at) FROM item_status_history h WHERE h.item_id = w.id AND h.source <> 'reassign'), w.created_at),
        w.unarchived_at) < sqlc.arg(cutoff)::timestamptz
  AND EXISTS (
        SELECT 1 FROM work_items c JOIN statuses cs ON cs.id = c.status_id
        WHERE c.parent_id = w.id AND c.deleted_at IS NULL AND c.archived_at IS NULL
          AND NOT (cs.category = ANY(sqlc.arg(categories)::text[])));

-- name: ListReconcileProjects :many
-- Projects with an archived, live item outside the given (closed)
-- categories: the Fase 1.1 api, rolled back for a while, showed archived
-- items on the board and may have moved some (spec §5.0.6). Archived projects
-- included. Read without a lock; Reconcile re-reads under the project lock.
SELECT DISTINCT w.project_id::uuid AS project_id
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.archived_at IS NOT NULL AND w.deleted_at IS NULL
  AND NOT (s.category = ANY(sqlc.arg(categories)::text[]))
ORDER BY 1;

-- name: LockReconcileCandidates :many
-- At most lim of one project's archived, live items outside the given
-- (closed) categories, locked in id order. Lean columns of items.Row. The
-- caller holds the project lock.
SELECT w.id, w.project_id, w.number, w.type, w.title, (w.description_text <> '')::boolean AS has_description, w.description_rev,
       w.status_id, w.priority, w.sort_key, w.due_date, w.created_by, w.requester_name, w.requester_email, w.completion_note,
       w.bug_severity, w.bug_app_version, w.bug_environment, w.bug_steps, w.version, w.created_at, w.updated_at,
       w.archived_at, w.unarchived_at, w.intake_state, w.intake_snoozed_until,
       w.start_date, w.estimate_points, w.parent_id, w.cycle_id
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.project_id = sqlc.arg(project_id)
  AND w.archived_at IS NOT NULL AND w.deleted_at IS NULL
  AND NOT (s.category = ANY(sqlc.arg(categories)::text[]))
ORDER BY w.id
LIMIT sqlc.arg(lim)
FOR UPDATE OF w;

-- name: CountArchivableInStatus :one
-- How many items "Arsipkan semua di kolom" would lock (the same predicate as
-- LockArchivableInStatus), read under the project lock before locking any,
-- so an over-cap column is refused without touching its rows.
SELECT count(*)::int AS n
FROM work_items
WHERE project_id = $1 AND status_id = $2
  AND deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted');
