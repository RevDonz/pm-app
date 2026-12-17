-- name: GetStatus :one
SELECT id, project_id, name, category FROM statuses WHERE id = $1;

-- name: MoveItemStatus :one
-- The only statement that changes work_items.status_id (workflow.Move and
-- workflow.ReassignStatus). completion_note is replaced only when set_note
-- is true.
UPDATE work_items SET
    status_id = sqlc.arg(status_id),
    sort_key = sqlc.arg(sort_key),
    completion_note = CASE WHEN sqlc.arg(set_note)::boolean THEN sqlc.narg(completion_note)::text ELSE completion_note END,
    version = version + 1,
    updated_at = now()
WHERE id = sqlc.arg(id)
RETURNING version, updated_at;

-- name: SetItemSortKey :exec
UPDATE work_items SET sort_key = $2, version = version + 1, updated_at = now() WHERE id = $1;

-- name: BumpItemVersion :exec
UPDATE work_items SET version = version + 1, updated_at = now() WHERE id = $1;

-- name: LockConfirmation :one
-- Scoped to the item so a foreign confirmation id never takes a row lock.
SELECT id, item_id, round, status, note, expires_at FROM confirmations WHERE id = $1 AND item_id = $2 FOR UPDATE;

-- name: GetConfirmation :one
SELECT id, item_id, round, status, note, expires_at FROM confirmations WHERE id = $1;

-- name: ResolveConfirmation :execrows
UPDATE confirmations SET status = sqlc.arg(status)::text, resolved_at = now()
WHERE id = sqlc.arg(id) AND status = 'pending';

-- name: NextConfirmationRound :one
SELECT (COALESCE(max(round), 0) + 1)::int AS round FROM confirmations WHERE item_id = $1;

-- name: InsertConfirmation :exec
INSERT INTO confirmations (id, item_id, round, status, note, expires_at)
VALUES ($1, $2, $3, 'pending', $4, now() + interval '7 days');

-- name: InsertRequesterLink :exec
INSERT INTO requester_links (id, item_id, email, token_hash) VALUES ($1, $2, $3, $4);

-- name: GetCommentReplyText :one
SELECT body_text, author_user_id FROM comments WHERE id = $1 AND item_id = $2 AND deleted_at IS NULL;

-- name: GetOutboxInfo :one
SELECT kind, to_email FROM email_outbox WHERE id = $1;

-- name: GetLastRequesterEmail :one
-- The item's requester.last_email row (same ordering as ListLastRequesterEmails).
-- Deliberately unlocked: the mail worker locks a sending row before taking the
-- project and item locks, so locking it here (after them) could deadlock.
SELECT id, status, to_email, html FROM email_outbox
WHERE item_id = sqlc.arg(item_id)
  AND kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: LockFailedEmail :one
-- Locks an outbox row only while it is failed; the worker never claims failed rows.
SELECT id, html FROM email_outbox WHERE id = $1 AND status = 'failed' FOR UPDATE;

-- name: ListDueConfirmations :many
-- @tried holds ids already attempted in this call so one failing row cannot starve the rest.
-- Plain read, deliberately without a row lock: workflow.Move locks project,
-- item, then confirmation, and a lock taken here first would invert that order.
-- Move rechecks under its own locks and answers ErrStale for anything stale.
SELECT c.id, c.item_id
FROM confirmations c
JOIN work_items i ON i.id = c.item_id AND i.deleted_at IS NULL
JOIN statuses s ON s.id = i.status_id AND s.category = 'awaiting_confirmation'
WHERE c.status = 'pending' AND c.expires_at <= @now::timestamptz
  AND c.id <> ALL(@tried::uuid[])
ORDER BY c.expires_at, c.id
LIMIT 50;

-- name: ListItemsInStatusForUpdate :many
-- workflow.ReassignStatus: every work_items row of the status, soft-deleted,
-- archived and intake ones included (the FK work_items.status_id), locked in
-- id order (lock order: project, status, then items by id). Lean columns of
-- items.Row.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE status_id = $1
ORDER BY id
FOR UPDATE;

-- name: ListDeletedItemIDsInStatus :many
-- The soft-deleted rows of the status. Read after ListItemsInStatusForUpdate
-- locked them, so deleted_at cannot change in between.
SELECT id FROM work_items WHERE status_id = $1 AND deleted_at IS NOT NULL;

-- name: GetPendingConfirmation :one
SELECT id, item_id, round, status, note, expires_at FROM confirmations WHERE item_id = $1 AND status = 'pending';
