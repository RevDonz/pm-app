-- name: GetTaskShare :one
-- The public link of one live task (NULL = not public), for members.
SELECT project_id, share_token FROM work_items WHERE id = $1 AND deleted_at IS NULL;

-- name: LockTaskShare :one
-- GetTaskShare with the row locked (after the project lock), and what
-- switching the link checks.
SELECT project_id, created_by, intake_state, share_token FROM work_items WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE;

-- name: SetTaskShare :exec
-- Switches the public link on (all set) or off (all NULL): version + 1, but
-- updated_at stays, the task itself did not change.
UPDATE work_items
SET share_token = sqlc.narg(share_token), share_token_hash = sqlc.narg(share_token_hash),
    shared_by = sqlc.narg(shared_by), shared_at = CASE WHEN sqlc.narg(share_token)::text IS NULL THEN NULL ELSE now() END,
    version = version + 1
WHERE id = sqlc.arg(id);

-- name: EndAllTaskShares :execrows
-- After a database restore: links switched off since the backup would be
-- alive again, so all of them end.
UPDATE work_items SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1
WHERE share_token IS NOT NULL;

-- name: ListSharedItemIDs :many
-- Which of a batch of tasks have a public link (items.assemble). Goes through
-- the partial index, which holds only those.
SELECT id FROM work_items WHERE share_token_hash IS NOT NULL AND id = ANY(sqlc.arg(item_ids)::uuid[]);

-- The three public reads below repeat one condition, "the link is alive": the
-- task not deleted and not an intake request, its project neither archived nor
-- the hidden system project. A dead link and an unknown one give no row.

-- name: GetSharedTask :one
-- All the public view shows of a task, and its id and project for the reads
-- that go with it.
SELECT w.id, w.project_id, p.key AS project_key, w.number, w.title, w.description, s.category, w.due_date
FROM work_items w
JOIN projects p ON p.id = w.project_id
JOIN statuses s ON s.id = w.status_id
WHERE w.share_token_hash = sqlc.arg(share_token_hash)::bytea AND w.deleted_at IS NULL
  AND (w.intake_state IS NULL OR w.intake_state = 'accepted') AND p.archived_at IS NULL AND NOT p.is_system;

-- name: SharedTaskExists :one
SELECT EXISTS (
    SELECT 1 FROM work_items w JOIN projects p ON p.id = w.project_id
    WHERE w.share_token_hash = sqlc.arg(share_token_hash)::bytea AND w.deleted_at IS NULL
      AND (w.intake_state IS NULL OR w.intake_state = 'accepted') AND p.archived_at IS NULL AND NOT p.is_system
)::boolean AS found;

-- name: SharedTaskProgress :one
-- The sub-task count as the app shows it: cancelled and archived ones count
-- neither way.
SELECT count(*) FILTER (WHERE s.category = 'done')::int AS done, count(*)::int AS total
FROM work_items c JOIN statuses s ON s.id = c.status_id
WHERE c.parent_id = sqlc.arg(parent_id)::uuid AND c.project_id = sqlc.arg(project_id) AND c.deleted_at IS NULL
  AND c.archived_at IS NULL AND (c.intake_state IS NULL OR c.intake_state = 'accepted') AND s.category <> 'cancelled';

-- name: ListSharedTaskFiles :many
SELECT id, file_name, size_bytes, (thumb_key IS NOT NULL)::boolean AS has_preview
FROM attachments WHERE item_id = $1
ORDER BY created_at, id;

-- name: GetSharedTaskFile :one
-- One attachment of the shared task and of no other: the link and the owner of
-- the file are checked in the same statement, on every request.
SELECT a.file_name, a.content_type, a.storage_key, a.thumb_key
FROM work_items w
JOIN projects p ON p.id = w.project_id
JOIN attachments a ON a.item_id = w.id
WHERE w.share_token_hash = sqlc.arg(share_token_hash)::bytea AND a.id = sqlc.arg(id) AND w.deleted_at IS NULL
  AND (w.intake_state IS NULL OR w.intake_state = 'accepted') AND p.archived_at IS NULL AND NOT p.is_system;
