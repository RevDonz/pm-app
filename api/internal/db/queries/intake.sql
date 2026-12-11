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
UPDATE work_items SET intake_state = 'accepted', intake_snoozed_until = NULL, intake_declined_at = NULL,
    cycle_id = sqlc.narg(cycle_id)::uuid, updated_at = now()
WHERE id = sqlc.arg(id) AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed');

-- name: SetIntakeDeclined :execrows
-- Decline keeps the request off the board for good (until reopened). The
-- version is not bumped here: workflow.DeclineIntake bumps it exactly once
-- (through the status move to cancelled). The guard makes a misuse change
-- nothing (0 rows). intake_declined_at is the "Ditolak" list's stable key.
UPDATE work_items SET intake_state = 'declined', intake_snoozed_until = NULL, intake_declined_at = now(), updated_at = now()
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
UPDATE work_items SET intake_state = 'pending', intake_snoozed_until = NULL, intake_declined_at = NULL, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND intake_state IN ('declined', 'snoozed');

-- name: ListDeclinedIntake :many
-- One page of the "Ditolak" tab, keyset on (intake_declined_at, id)
-- descending: the moment of the decline, which no later write moves (a PATCH
-- or a status reassign rewrites updated_at), so pages never skip or repeat a
-- row (work_items_declined_idx). The lean column list of items.Row. The
-- caller checked the project is visible.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL AND intake_state = 'declined'
  AND (sqlc.narg(cursor_at)::timestamptz IS NULL
       OR (intake_declined_at, id) < (sqlc.narg(cursor_at)::timestamptz, sqlc.narg(cursor_id)::uuid))
ORDER BY intake_declined_at DESC, id DESC
LIMIT sqlc.arg(lim);

-- name: GetIntakeDeclinedAt :one
-- The keyset position of a row of the "Ditolak" page (its next_cursor).
SELECT intake_declined_at::timestamptz AS declined_at FROM work_items WHERE id = $1;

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

-- name: ListIntakeReconcileProjects :many
-- Projects with a live intake request that a rolled-back Fase 1.1 api (which
-- shows intake requests on the board) moved out of where intake keeps it
-- (final review I1):
--   - pending or snoozed outside backlog/unstarted. Fase 2 itself moves a
--     request only by deleting its status (ReassignStatus, history source
--     'reassign', open categories only, ruling F22b), so a request in
--     started/review counts only when its latest status-history row is not
--     a reassign; one in awaiting_confirmation/done/cancelled always counts;
--   - declined outside cancelled (Fase 2 never moves one there).
-- Only live intake requests are read (work_items_intake_live_idx), at most
-- lim projects per call. Read without a lock; ReconcileIntake re-reads under
-- the project lock.
SELECT DISTINCT w.project_id::uuid AS project_id
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.deleted_at IS NULL AND w.intake_state IN ('pending', 'snoozed', 'declined')
  AND ((w.intake_state IN ('pending', 'snoozed') AND s.category NOT IN ('backlog', 'unstarted')
        AND (s.category NOT IN ('started', 'review')
             OR (SELECT h.source FROM item_status_history h WHERE h.item_id = w.id
                 ORDER BY h.at DESC, h.id DESC LIMIT 1) IS DISTINCT FROM 'reassign'))
       OR (w.intake_state = 'declined' AND s.category <> 'cancelled'))
ORDER BY 1
LIMIT sqlc.arg(lim);

-- name: LockIntakeReconcileCandidates :many
-- At most lim of one project's stranded intake requests (the predicate of
-- ListIntakeReconcileProjects), locked in id order. Lean columns of
-- items.Row. The caller holds the project lock.
SELECT w.id, w.project_id, w.number, w.type, w.title, (w.description_text <> '')::boolean AS has_description, w.description_rev,
       w.status_id, w.priority, w.sort_key, w.due_date, w.created_by, w.requester_name, w.requester_email, w.completion_note,
       w.bug_severity, w.bug_app_version, w.bug_environment, w.bug_steps, w.version, w.created_at, w.updated_at,
       w.archived_at, w.unarchived_at, w.intake_state, w.intake_snoozed_until,
       w.start_date, w.estimate_points, w.parent_id, w.cycle_id
FROM work_items w JOIN statuses s ON s.id = w.status_id
WHERE w.project_id = sqlc.arg(project_id) AND w.deleted_at IS NULL
  AND w.intake_state IN ('pending', 'snoozed', 'declined')
  AND ((w.intake_state IN ('pending', 'snoozed') AND s.category NOT IN ('backlog', 'unstarted')
        AND (s.category NOT IN ('started', 'review')
             OR (SELECT h.source FROM item_status_history h WHERE h.item_id = w.id
                 ORDER BY h.at DESC, h.id DESC LIMIT 1) IS DISTINCT FROM 'reassign'))
       OR (w.intake_state = 'declined' AND s.category <> 'cancelled'))
ORDER BY w.id
LIMIT sqlc.arg(lim)
FOR UPDATE OF w;

-- name: SetIntakeReconciled :one
-- The roll-forward reconcile accepts a stranded request where it stands: the
-- status stays (a rolled-back api already moved it), the version is bumped
-- here. The guard makes a request that left intake meanwhile change nothing.
UPDATE work_items SET intake_state = 'accepted', intake_snoozed_until = NULL, intake_declined_at = NULL,
    version = version + 1, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed', 'declined')
RETURNING version, updated_at;
