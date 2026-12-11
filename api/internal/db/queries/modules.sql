-- name: InsertModule :one
INSERT INTO modules (id, project_id, name, description, lead_user_id, start_date, target_date, created_by)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
RETURNING id, project_id, name, description, lead_user_id, start_date, target_date, version, created_at;

-- name: GetModule :one
SELECT id, project_id, name, description, lead_user_id, start_date, target_date, version, created_at
FROM modules WHERE id = $1;

-- name: GetModuleProjectID :one
SELECT project_id FROM modules WHERE id = $1;

-- name: UpdateModule :one
UPDATE modules SET name = $2, description = $3, lead_user_id = $4, start_date = $5, target_date = $6,
    version = version + 1, updated_at = now()
WHERE id = $1
RETURNING id, project_id, name, description, lead_user_id, start_date, target_date, version, created_at;

-- name: ModuleNameTaken :one
-- Another module of the project with this name, ignoring case.
SELECT EXISTS (
    SELECT 1 FROM modules
    WHERE project_id = sqlc.arg(project_id) AND lower(name) = lower(sqlc.arg(name)::text)
      AND id <> sqlc.arg(except_id)::uuid
)::boolean AS taken;

-- name: DeleteModuleMembership :exec
DELETE FROM work_item_modules WHERE module_id = $1;

-- name: DeleteModule :exec
DELETE FROM modules WHERE id = $1;

-- name: ListProjectModules :many
SELECT id, project_id, name, description, lead_user_id, start_date, target_date, version, created_at
FROM modules WHERE project_id = $1 ORDER BY lower(name), id;

-- name: ModulesInProject :many
SELECT id, name FROM modules WHERE project_id = sqlc.arg(project_id) AND id = ANY(sqlc.arg(module_ids)::uuid[]);

-- name: ListItemModules :many
SELECT item_id, module_id FROM work_item_modules
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[]) ORDER BY item_id, module_id;

-- name: InsertItemModule :exec
INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;

-- name: DeleteItemModules :exec
DELETE FROM work_item_modules WHERE item_id = $1 AND module_id = ANY(sqlc.arg(module_ids)::uuid[]);
