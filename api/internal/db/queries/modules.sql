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

-- name: CountProjectModules :one
-- The project's modules (the per-project cap). Under the project lock, which
-- every module insert takes.
SELECT count(*)::int AS n FROM modules WHERE project_id = $1;

-- name: DeleteModuleMembershipsForItem :exec
-- Item deleted: its module memberships go with it, without events (the
-- client drops the item on item.deleted/intake.deleted).
DELETE FROM work_item_modules WHERE item_id = $1;

-- name: DeleteDeletedItemsModuleMemberships :execrows
-- The roll-forward safety net (final review M7): at most sqlc.arg(batch)
-- memberships left on soft-deleted items by a deleter that did not remove
-- them (the Fase 1.1 api, or a Fase 2 api before
-- DeleteModuleMembershipsForItem). Starts from the deleted items
-- (work_items_deleted_idx); rows are taken in (item_id, module_id) order and
-- rows another transaction holds (a module delete) are skipped, so the sweep
-- never waits on a lock and cannot deadlock with it.
WITH victim AS (
    SELECT wm.item_id, wm.module_id
    FROM work_items w
    JOIN work_item_modules wm ON wm.item_id = w.id
    WHERE w.deleted_at IS NOT NULL
    ORDER BY wm.item_id, wm.module_id
    LIMIT sqlc.arg(batch)::int
    FOR UPDATE OF wm SKIP LOCKED
)
DELETE FROM work_item_modules wm USING victim v
WHERE wm.item_id = v.item_id AND wm.module_id = v.module_id;
