-- Cycles (spec §5.7). Every writer runs after the project lock
-- (RequireWrite), which serialises the overlap check with the write.

-- name: InsertCycle :one
INSERT INTO cycles (id, project_id, name, goal, start_date, end_date, created_by)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING id, project_id, name, goal, start_date, end_date, version, created_at;

-- name: GetCycle :one
SELECT id, project_id, name, goal, start_date, end_date, version, created_at
FROM cycles WHERE id = $1;

-- name: GetCycleProjectID :one
-- Resolves the project of a cycle before locking it; also the item-side
-- check that a cycle_id belongs to the item's project.
SELECT project_id FROM cycles WHERE id = $1;

-- name: UpdateCycle :one
UPDATE cycles SET name = $2, goal = $3, start_date = $4, end_date = $5,
    version = version + 1, updated_at = now()
WHERE id = $1
RETURNING id, project_id, name, goal, start_date, end_date, version, created_at;

-- name: OverlappingCycle :many
-- The first other cycle of the project whose dates intersect [start, end]
-- (both inclusive); empty when none. The caller holds the project lock.
SELECT id, name FROM cycles
WHERE project_id = sqlc.arg(project_id) AND id <> sqlc.arg(except_id)::uuid
  AND start_date <= sqlc.arg(end_date)::date AND end_date >= sqlc.arg(start_date)::date
ORDER BY start_date, id
LIMIT 1;

-- name: ListProjectCycles :many
-- snapshot.cycles: every cycle of the project, oldest start first.
SELECT id, project_id, name, goal, start_date, end_date, version, created_at
FROM cycles WHERE project_id = $1 ORDER BY start_date, id;

-- name: InsertScopeHistory :exec
-- One item_scope_history row: the item's full scope state after the change,
-- at now() (start of the transaction). Only items.RecordScope calls it.
INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, removed, actor_user_id, source, at)
VALUES (sqlc.arg(id), sqlc.arg(project_id), sqlc.arg(item_id), sqlc.narg(cycle_id), sqlc.narg(estimate_points),
        sqlc.arg(removed), sqlc.narg(actor_user_id), sqlc.arg(source), now());
