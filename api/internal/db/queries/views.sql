-- name: LockPersonalViews :exec
-- Serialises the personal views of one (project, owner) for the 50-view
-- limit (two-key advisory lock; class is views.lockPersonalViews, registered
-- in jobs/prune.go). Released at the end of the transaction.
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int,
    hashtext(sqlc.arg(project_id)::uuid::text || ':' || sqlc.arg(owner_user_id)::uuid::text));

-- name: CountPersonalViews :one
SELECT count(*) FROM saved_views
WHERE project_id = $1 AND owner_user_id = $2 AND scope = 'personal';

-- name: CountSharedViews :one
SELECT count(*) FROM saved_views WHERE project_id = $1 AND scope = 'shared';

-- name: InsertView :one
INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, sort, updated_by)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $4)
RETURNING id, project_id, scope, owner_user_id, name, filter, layout, sort, version, created_at, updated_at, updated_by;

-- name: GetView :one
SELECT id, project_id, scope, owner_user_id, name, filter, layout, sort, version, created_at, updated_at, updated_by
FROM saved_views WHERE id = $1;

-- name: UpdateView :one
-- A nil narg keeps the column; sort is replaced only when set_sort (null
-- clears it). scope and owner never change.
UPDATE saved_views SET
    name = COALESCE(sqlc.narg('name'), name),
    filter = COALESCE(sqlc.narg('filter'), filter),
    layout = COALESCE(sqlc.narg('layout'), layout),
    sort = CASE WHEN sqlc.arg(set_sort)::boolean THEN sqlc.narg('sort') ELSE sort END,
    version = version + 1,
    updated_at = now(),
    updated_by = sqlc.arg(updated_by)
WHERE id = sqlc.arg(id) AND scope = sqlc.arg(scope)
RETURNING id, project_id, scope, owner_user_id, name, filter, layout, sort, version, created_at, updated_at, updated_by;

-- name: DeleteView :execrows
DELETE FROM saved_views WHERE id = $1 AND scope = $2;

-- name: ListPersonalViews :many
SELECT id, project_id, scope, owner_user_id, name, filter, layout, sort, version, created_at, updated_at, updated_by
FROM saved_views WHERE project_id = $1 AND owner_user_id = $2 AND scope = 'personal'
ORDER BY lower(name), id;

-- name: ListSharedViews :many
SELECT id, project_id, scope, owner_user_id, name, filter, layout, sort, version, created_at, updated_at, updated_by
FROM saved_views WHERE project_id = $1 AND scope = 'shared'
ORDER BY lower(name), id;
