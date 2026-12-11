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
       archived_at, unarchived_at, intake_state, intake_snoozed_until
FROM work_items
WHERE project_id = $1 AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed')
ORDER BY created_at DESC, id;

-- name: SetIntakeAccepted :execrows
-- Accept puts the request on the board. The version is not bumped here:
-- workflow.AcceptIntake bumps it exactly once (through the status move, or
-- BumpItemVersion when the status stays). The guard makes a misuse change
-- nothing (0 rows) instead of accepting twice.
UPDATE work_items SET intake_state = 'accepted', intake_snoozed_until = NULL, updated_at = now()
WHERE id = $1 AND deleted_at IS NULL AND intake_state IN ('pending', 'snoozed');
