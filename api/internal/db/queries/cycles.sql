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

-- name: BumpCycleVersions :execrows
-- An import attached items to these cycles with backdated history
-- (cycles.Touch).
UPDATE cycles SET version = version + 1, updated_at = now()
WHERE project_id = sqlc.arg(project_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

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
-- at now() (start of the transaction) unless given: only an import with an
-- original creation time writes one (G46). Only items.RecordScope calls it.
INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, removed, actor_user_id, source, at)
VALUES (sqlc.arg(id), sqlc.arg(project_id), sqlc.arg(item_id), sqlc.narg(cycle_id), sqlc.narg(estimate_points),
        sqlc.arg(removed), sqlc.narg(actor_user_id), sqlc.arg(source), COALESCE(sqlc.narg(at)::timestamptz, now()));

-- name: InsertImportedScopeHistory :exec
-- InsertScopeHistory for many items of an import in one statement
-- (items.ImportBatch). The arrays run in parallel; -1 in estimate_points
-- and NULL in ats stand for NULL and now().
INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, removed, actor_user_id, source, at)
SELECT h.id, sqlc.arg(project_id)::uuid, h.item_id, h.cycle_id, NULLIF(h.estimate_points, -1), false,
       sqlc.arg(actor_user_id)::uuid, sqlc.arg(source)::text, COALESCE(h.at, now())
FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS id, unnest(sqlc.arg(item_ids)::uuid[]) AS item_id,
             unnest(sqlc.arg(cycle_ids)::uuid[]) AS cycle_id,
             unnest(sqlc.arg(estimate_points)::smallint[]) AS estimate_points,
             unnest(sqlc.arg(ats)::timestamptz[]) AS at) h;

-- name: DeleteCycle :exec
-- The caller detached every item first (work_items.cycle_id has no ON DELETE).
DELETE FROM cycles WHERE id = $1;

-- Burndown and progress (spec §5.7). The candidates of a set of cycles are
-- the items with a scope row in one of them (item_scope_history_cycle_idx);
-- every row of those items before max_t is read, since the item may have
-- left and come back. max_t is the latest T any requested day is read at,
-- min(now, 00:00 WIB after the last end_date), computed in Go: a row at or
-- after it is never read. The caller checked the project is visible.

-- name: ListBurndownScope :many
SELECT h.id, h.item_id, h.cycle_id, h.estimate_points, h.removed, h.at
FROM item_scope_history h
WHERE h.item_id IN (SELECT c.item_id FROM item_scope_history c WHERE c.cycle_id = ANY(sqlc.arg(cycle_ids)::uuid[]))
  AND h.at < sqlc.arg(max_t)::timestamptz
ORDER BY h.at, h.id;

-- name: ListBurndownStatus :many
SELECT s.id, s.item_id, s.to_category, s.at
FROM item_status_history s
WHERE s.item_id IN (SELECT c.item_id FROM item_scope_history c WHERE c.cycle_id = ANY(sqlc.arg(cycle_ids)::uuid[]))
  AND s.at < sqlc.arg(max_t)::timestamptz
ORDER BY s.at, s.id;

-- name: ListVelocityStatus :many
-- The status rows velocity needs (cycles.LoadVelocity): for each cycle and
-- its T (the end of its last day) and each of its candidates (items with a
-- scope row in it), the item's last status row before T. Only the category
-- at T is read, so the rest of the history is not loaded. Served by
-- item_scope_history_cycle_idx and item_status_history_item_at_idx.
SELECT s.id, s.item_id, s.to_category, s.at
FROM generate_subscripts(sqlc.arg(cycle_ids)::uuid[], 1) AS k (n) -- ts[n] is the T of cycle_ids[n]
CROSS JOIN LATERAL (
    SELECT DISTINCT c.item_id FROM item_scope_history c WHERE c.cycle_id = (sqlc.arg(cycle_ids)::uuid[])[k.n]
) i
CROSS JOIN LATERAL (
    SELECT h.id, h.item_id, h.to_category, h.at
    FROM item_status_history h
    WHERE h.item_id = i.item_id AND h.at < (sqlc.arg(ts)::timestamptz[])[k.n]
    ORDER BY h.at DESC, h.id DESC
    LIMIT 1
) s;

-- name: ListBurndownDeleted :many
-- The soft-deleted candidates and when they were deleted (any time: Compute
-- compares deleted_at with each T).
SELECT w.id, w.deleted_at
FROM work_items w
WHERE w.id IN (SELECT c.item_id FROM item_scope_history c WHERE c.cycle_id = ANY(sqlc.arg(cycle_ids)::uuid[]))
  AND w.deleted_at IS NOT NULL;

-- name: ModuleProgress :many
-- Per module of the project, its tasks (soft-deleted and intake items are not
-- counted; archived ones are, so progress does not drop after archiving) by
-- category, and their points
-- (null as 0). Modules without tasks are listed with zeros. points_total is
-- the raw sum over every counted task, cancelled ones included; clients that
-- leave cancelled tasks out of the denominator subtract points_cancelled.
SELECT m.id AS module_id,
       count(w.id)::int AS total,
       (count(w.id) FILTER (WHERE s.category = 'done'))::int AS done,
       (count(w.id) FILTER (WHERE s.category = 'cancelled'))::int AS cancelled,
       COALESCE(sum(w.estimate_points), 0)::int AS points_total,
       COALESCE(sum(w.estimate_points) FILTER (WHERE s.category = 'done'), 0)::int AS points_done,
       COALESCE(sum(w.estimate_points) FILTER (WHERE s.category = 'cancelled'), 0)::int AS points_cancelled
FROM modules m
LEFT JOIN work_item_modules wm ON wm.module_id = m.id
LEFT JOIN work_items w ON w.id = wm.item_id
     AND w.deleted_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
LEFT JOIN statuses s ON s.id = w.status_id
WHERE m.project_id = $1
GROUP BY m.id
ORDER BY lower(m.name), m.id;

-- name: LockCycleItems :many
-- Every item in the cycle, deleted and archived ones included (cycle delete
-- detaches them all), locked in id order (lock order: project, then items by
-- id). The caller holds the project lock.
SELECT id, deleted_at, estimate_points FROM work_items
WHERE cycle_id = $1
ORDER BY id
FOR UPDATE;

-- name: ListCycleLiveItems :many
-- The lean items.Row of the cycle's items that are not deleted (archived
-- included), already locked by LockCycleItems, for their events.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE cycle_id = $1 AND deleted_at IS NULL
ORDER BY id;

-- name: DetachCycleItems :many
-- Cycle delete: every item leaves the cycle with a version bump (the caller
-- writes a cycle_delete scope row per item and routes the events).
UPDATE work_items SET cycle_id = NULL, version = version + 1, updated_at = now()
WHERE cycle_id = $1
RETURNING id, version, updated_at;

-- name: LockCarryOverItems :many
-- Carry-over candidates: items of the cycle that are not deleted, not
-- archived (read-only, and the archive only holds closed work) and not in a
-- done or cancelled status, locked in id order. The lean items.Row columns.
SELECT w.id, w.project_id, w.number, w.type, w.title, (w.description_text <> '')::boolean AS has_description, w.description_rev,
       w.status_id, w.priority, w.sort_key, w.due_date, w.created_by, w.requester_name, w.requester_email, w.completion_note,
       w.bug_severity, w.bug_app_version, w.bug_environment, w.bug_steps, w.version, w.created_at, w.updated_at,
       w.archived_at, w.unarchived_at, w.intake_state, w.intake_snoozed_until,
       w.start_date, w.estimate_points, w.parent_id, w.cycle_id
FROM work_items w
JOIN statuses s ON s.id = w.status_id
WHERE w.cycle_id = $1 AND w.deleted_at IS NULL AND w.archived_at IS NULL
  AND s.category NOT IN ('done', 'cancelled')
ORDER BY w.id
FOR UPDATE OF w;

-- name: MoveItemsToCycle :many
-- Carry-over: the locked items join the target cycle with a version bump.
UPDATE work_items SET cycle_id = sqlc.arg(cycle_id)::uuid, version = version + 1, updated_at = now()
WHERE id = ANY(sqlc.arg(ids)::uuid[])
RETURNING id, version, updated_at;

-- name: CountProjectCycles :one
-- The project's cycles (the per-project cap). Under the project lock, which
-- every cycle insert takes.
SELECT count(*)::int AS n FROM cycles WHERE project_id = $1;
