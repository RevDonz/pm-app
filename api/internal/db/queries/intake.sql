-- Intake (spec §5.5). Requests waiting to be screened are work_items with
-- intake_state pending or snoozed; declined ones stay off the board too.
-- Every writer runs after the project lock, then the item lock; the status
-- itself only changes through workflow (MoveItemStatus).

-- name: ListProjectIntake :many
-- snapshot.intake: the pending and snoozed requests of a project, newest
-- first (work_items_intake_idx). The lean column list of items.Row. The
-- caller checked the project is visible (the snapshot's projects.Require).
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE project_id = $1 AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed')
ORDER BY created_at DESC, id;

-- name: SetIntakeAccepted :execrows
-- Accept puts the request on the board. The version is not bumped here:
-- workflow.AcceptIntake bumps it exactly once (through the status move, or
-- BumpItemVersion when the status stays). The guard makes a misuse change
-- nothing (0 rows) instead of accepting twice. cycle_id is the cycle chosen
-- in the accept dialog (validated by the caller) or NULL: a request is never
-- in a cycle before it is accepted.
UPDATE work_items SET intake_state = 'accepted', intake_snoozed_until = NULL,
    cycle_id = sqlc.narg(cycle_id)::uuid, updated_at = now()
WHERE id = sqlc.arg(id) AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed');

-- name: SetIntakeDeclined :execrows
-- Decline keeps the request off the board for good (until reopened). The
-- version is not bumped here: workflow.DeclineIntake bumps it exactly once
-- (through the status move to cancelled). The guard makes a misuse change
-- nothing (0 rows).
UPDATE work_items SET intake_state = 'declined', intake_snoozed_until = NULL, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed');

-- name: SetIntakeSnoozed :execrows
-- Snooze (or re-snooze) a pending or snoozed request until a WIB date that
-- the caller computed in Go. Bumps the version itself: no status moves.
UPDATE work_items SET intake_state = 'snoozed', intake_snoozed_until = sqlc.arg(until)::date,
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed');

-- name: SetIntakePending :execrows
-- Reopen a declined or snoozed request. The version is not bumped here:
-- workflow.ReopenIntake bumps it exactly once (status move, or
-- BumpItemVersion for a snoozed request that keeps its status).
UPDATE work_items SET intake_state = 'pending', intake_snoozed_until = NULL, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND intake_state IN ('declined', 'snoozed');

-- name: ListDeclinedIntake :many
-- One page of the "Ditolak" tab, keyset on (updated_at, id) descending. The
-- lean column list of items.Row. The caller checked the project is visible.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL AND intake_state = 'declined'
  AND (sqlc.narg(cursor_at)::timestamptz IS NULL
       OR (updated_at, id) < (sqlc.narg(cursor_at)::timestamptz, sqlc.narg(cursor_id)::uuid))
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(lim);

-- name: ListDueSnoozedIntake :many
-- Snoozed requests whose WIB date has come (today computed in Go), read
-- without locks: the unsnooze job re-checks each under the item lock.
-- Requests of archived projects are skipped (ruling F32: an archived project
-- is frozen; they come back on the first run after a restore).
SELECT w.id FROM work_items w JOIN projects p ON p.id = w.project_id
WHERE w.deleted_at IS NULL AND w.intake_state = 'snoozed' AND w.intake_snoozed_until <= sqlc.arg(today)::date
  AND p.archived_at IS NULL
ORDER BY w.intake_snoozed_until, w.id
LIMIT sqlc.arg(lim);
