-- Custom statuses (spec §5.1). Every writer runs after the project lock
-- (mutation.RequireWrite); the status row is locked (LockStatus) after it,
-- then items, then confirmations.

-- name: GetStatusProjectID :one
-- project_id is immutable: a plain read finds the project to lock first.
SELECT project_id FROM statuses WHERE id = $1;

-- name: LockStatus :one
-- Re-reads the status under the project lock and locks it (FOR UPDATE also
-- blocks FK checks of rows that would start pointing at it).
SELECT id, project_id, name, category, position, color FROM statuses
WHERE id = $1 FOR UPDATE;

-- name: StatusNameTaken :one
-- Whether another status of the project has this name, case-insensitively
-- (statuses_project_name_idx). except_id is the status being renamed.
SELECT EXISTS (
    SELECT 1 FROM statuses
    WHERE project_id = sqlc.arg(project_id) AND lower(name) = lower(sqlc.arg(name)::text)
      AND id <> sqlc.arg(except_id)
)::boolean;

-- name: StatusHasItems :one
-- Any work_items row at all, soft-deleted, archived and intake included (the
-- FK work_items.status_id).
SELECT EXISTS (SELECT 1 FROM work_items WHERE status_id = $1)::boolean;

-- name: UpdateStatus :one
-- Name, color and category; NULL keeps the current value.
UPDATE statuses SET
    name = COALESCE(sqlc.narg(name)::text, name),
    color = COALESCE(sqlc.narg(color)::text, color),
    category = COALESCE(sqlc.narg(category)::text, category)
WHERE id = sqlc.arg(id)
RETURNING id, project_id, name, category, position, color;

-- name: SetStatusPositions :execrows
-- Rewrites positions 0..n-1 in the order of status_ids (all of the project).
UPDATE statuses s SET position = (o.ord - 1)::int
FROM unnest(sqlc.arg(status_ids)::uuid[]) WITH ORDINALITY AS o(id, ord)
WHERE s.id = o.id AND s.project_id = sqlc.arg(project_id);

-- name: StatusUsage :many
-- Per status of the project, in position order: its non-deleted items
-- (board, archived and intake) and, of those, the archived ones.
SELECT s.id AS status_id,
       count(w.id) FILTER (WHERE w.deleted_at IS NULL)::int AS items,
       count(w.id) FILTER (WHERE w.deleted_at IS NULL AND w.archived_at IS NOT NULL)::int AS archived
FROM statuses s
LEFT JOIN work_items w ON w.status_id = s.id
WHERE s.project_id = $1
GROUP BY s.id, s.position
ORDER BY s.position, s.id;

-- name: StatusHasPendingConfirmation :one
-- Whether a live item (board, archived or intake) of the status has a pending
-- requester round. Plain read: the caller holds the project lock, which every
-- writer of confirmations takes first.
SELECT EXISTS (
    SELECT 1 FROM confirmations c
    JOIN work_items w ON w.id = c.item_id
    WHERE w.status_id = $1 AND w.deleted_at IS NULL AND c.status = 'pending'
)::boolean;

-- name: DeleteStatus :execrows
DELETE FROM statuses WHERE id = $1;
