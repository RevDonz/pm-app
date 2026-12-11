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

-- name: SetItemUnarchived :one
-- unarchived_at restarts the auto-archive clock (Ruling B2).
UPDATE work_items SET archived_at = NULL, unarchived_at = now(), version = version + 1, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NOT NULL
RETURNING version;

-- name: ListArchivedItems :many
-- One page of the archive page, newest archive first, keyset on
-- (archived_at, id). pattern is NULL (no search) or an ILIKE pattern whose
-- wildcards the caller escaped; it matches the key ("BIL-142") or the title.
-- The lean column list of items.Row (struct conversion). The caller checked
-- the project is visible (single-project check, pm_can_view_project).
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
