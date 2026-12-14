-- name: GetItemProjectID :one
-- Plain read used to resolve the project before locking anything.
SELECT project_id FROM work_items WHERE id = $1 AND deleted_at IS NULL;

-- name: LockItem :one
-- Full row including the description doc; only applyPatch needs it. Explicit
-- column list: never SELECT * from work_items (generated/search columns).
-- archived_at: applyPatch refuses archived items (items.GateArchived);
-- intake_state: the gate helpers read the same form as on items.Row.
-- cycle_id: compared to write a scope row only when it changes.
SELECT id, project_id, number, type, title, description, description_text, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, intake_state, start_date, estimate_points, parent_id, cycle_id
FROM work_items WHERE id = $1 AND deleted_at IS NULL FOR UPDATE;

-- name: LockItemLean :one
-- Lean row (no description doc), the lock the workflow and requester paths take.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items WHERE id = $1 AND deleted_at IS NULL FOR UPDATE;

-- name: GetItem :one
-- Archived and intake items included (panel, archive page, intake); deleted
-- ones are not.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items WHERE id = $1 AND deleted_at IS NULL;

-- name: ListProjectItems :many
-- The board. "On the board" (spec §5.0.3) is defined once, here, and used
-- verbatim below and by the partial index work_items_live_idx (0017):
-- ON_BOARD: deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE project_id = $1 AND deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')
ORDER BY sort_key, id;

-- name: ListAnalyticsItems :many
-- The analytics item set (spec §5.5, G15): not deleted and not in intake
-- (intake_state NULL or 'accepted'), archived items included (the historical
-- series count them), in no particular order. Only the columns filter.Match
-- and analytics.Compute read: on 10 000 items the cost is the transfer and
-- decoding, so a column added here must be needed by one of them.
SELECT id, number, type, title, status_id, priority, due_date, start_date, requester_email,
       created_at, archived_at, estimate_points, cycle_id
FROM work_items
WHERE project_id = $1 AND deleted_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted');

-- The children of the analytics item set that filter.Match and
-- analytics.Compute read (items.LoadProjectForAnalytics), by project with a
-- join instead of item_id = ANY(<every id>), which cost 50-80 ms per read on
-- 10 000 items. Unordered: both only test membership or count.

-- name: ListAnalyticsAssignees :many
SELECT a.item_id, a.user_id FROM work_item_assignees a JOIN work_items w ON w.id = a.item_id
WHERE w.project_id = $1 AND w.deleted_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted');

-- name: ListAnalyticsLabels :many
SELECT l.item_id, l.label_id FROM work_item_labels l JOIN work_items w ON w.id = l.item_id
WHERE w.project_id = $1 AND w.deleted_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted');

-- name: ListAnalyticsModules :many
SELECT m.item_id, m.module_id FROM work_item_modules m JOIN work_items w ON w.id = m.item_id
WHERE w.project_id = $1 AND w.deleted_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted');

-- name: GetItemDescription :one
SELECT description FROM work_items WHERE id = $1;

-- name: GetProjectKey :one
SELECT key FROM projects WHERE id = $1;

-- name: NextItemNumber :one
UPDATE projects SET item_seq = item_seq + 1 WHERE id = $1 RETURNING item_seq, key;

-- name: ReserveItemNumbers :one
-- NextItemNumber for n items at once (an import): the last of the n numbers.
UPDATE projects SET item_seq = item_seq + sqlc.arg(n)::int WHERE id = sqlc.arg(id) RETURNING item_seq;

-- name: MaxItemSortKey :one
SELECT COALESCE(max(sort_key), '')::text AS sort_key FROM work_items WHERE project_id = $1 AND deleted_at IS NULL;

-- name: InsertItem :exec
-- intake_state is NULL for a board item, 'pending' for an intake request.
-- start_date, estimate_points, parent_id and cycle_id were validated by the
-- caller under the project lock (parent: same project, active, not a
-- sub-task; cycle: of the same project, and none for an intake request).
-- import_source/import_ref are both NULL or both set (importers only, G51);
-- created_at is the original creation time of an imported task (G46), else
-- now(); updated_at is always the insert time.
INSERT INTO work_items (id, project_id, number, type, title, description, description_text, status_id,
                        priority, sort_key, due_date, created_by, requester_name, requester_email,
                        create_mutation_id, intake_state, start_date, estimate_points, parent_id, cycle_id,
                        import_source, import_ref, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, sqlc.narg(create_mutation_id),
        sqlc.narg(intake_state), sqlc.narg(start_date), sqlc.narg(estimate_points), sqlc.narg(parent_id),
        sqlc.narg(cycle_id), sqlc.narg(import_source), sqlc.narg(import_ref),
        COALESCE(sqlc.narg(created_at)::timestamptz, now()));

-- name: InsertImportedItems :exec
-- InsertItem for many items of an import in one statement (items.ImportBatch,
-- which builds the rows the same way as Insert). The arrays run in
-- parallel; an empty text (intake state, source, ref), the nil uuid, -1
-- (estimate) and NULL stand for NULL.
-- An import has no requester and no create_mutation_id.
INSERT INTO work_items (id, project_id, number, type, title, description, description_text, status_id,
                        priority, sort_key, due_date, created_by, intake_state, start_date, estimate_points,
                        parent_id, cycle_id, import_source, import_ref, created_at)
SELECT i.id, sqlc.arg(project_id)::uuid, i.number, i.type, i.title, i.description, i.description_text, i.status_id,
       i.priority, i.sort_key, i.due_date, sqlc.arg(created_by)::uuid, NULLIF(i.intake_state, ''), i.start_date,
       NULLIF(i.estimate_points, -1), NULLIF(i.parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
       NULLIF(i.cycle_id, '00000000-0000-0000-0000-000000000000'::uuid), NULLIF(i.import_source, ''),
       NULLIF(i.import_ref, ''), COALESCE(i.created_at, now())
FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS id, unnest(sqlc.arg(numbers)::int[]) AS number,
             unnest(sqlc.arg(types)::text[]) AS type, unnest(sqlc.arg(titles)::text[]) AS title,
             unnest(sqlc.arg(descriptions)::jsonb[]) AS description,
             unnest(sqlc.arg(description_texts)::text[]) AS description_text,
             unnest(sqlc.arg(status_ids)::uuid[]) AS status_id, unnest(sqlc.arg(priorities)::text[]) AS priority,
             unnest(sqlc.arg(sort_keys)::text[]) AS sort_key, unnest(sqlc.arg(due_dates)::date[]) AS due_date,
             unnest(sqlc.arg(intake_states)::text[]) AS intake_state,
             unnest(sqlc.arg(start_dates)::date[]) AS start_date,
             unnest(sqlc.arg(estimate_points)::smallint[]) AS estimate_points,
             unnest(sqlc.arg(parent_ids)::uuid[]) AS parent_id, unnest(sqlc.arg(cycle_ids)::uuid[]) AS cycle_id,
             unnest(sqlc.arg(import_sources)::text[]) AS import_source,
             unnest(sqlc.arg(import_refs)::text[]) AS import_ref,
             unnest(sqlc.arg(created_ats)::timestamptz[]) AS created_at) i;

-- name: ImportedRefs :many
-- Which of refs were already imported into the project from source,
-- soft-deleted tasks included (G51: a deleted import is not recreated).
-- Served by work_items_import_ref_uq.
SELECT import_ref::text AS import_ref, (deleted_at IS NOT NULL)::boolean AS deleted
FROM work_items
WHERE project_id = sqlc.arg(project_id) AND import_source = sqlc.arg(import_source)::text
  AND import_ref = ANY(sqlc.arg(refs)::text[]);

-- name: GetItemByCreateMutationID :one
-- Deleted rows included: the caller answers 404 for them. Needs the project lock.
SELECT id, deleted_at FROM work_items
WHERE project_id = $1 AND created_by = $2 AND create_mutation_id = $3;

-- name: UpdateItemFields :exec
-- The only description writer after insert. description_rev is bumped here,
-- in SQL, whenever the stored doc changes (the right-hand description is the
-- old value), so no caller can forget it. A changed cycle_id or
-- estimate_points also needs an item_scope_history row (items.RecordScope,
-- written by applyPatch).
UPDATE work_items SET
    title = $2, type = $3, priority = $4, due_date = $5,
    description_rev = description_rev + (description IS DISTINCT FROM $6)::int,
    description = $6, description_text = $7,
    requester_name = $8, requester_email = $9,
    bug_severity = $10, bug_app_version = $11, bug_environment = $12, bug_steps = $13,
    start_date = $14, estimate_points = $15, parent_id = $16, cycle_id = $17,
    version = version + 1, updated_at = now()
WHERE id = $1;

-- name: GetItemRef :one
-- The {id, key} of an item for activity data (parent_changed). Deleted and
-- archived items included: a parent_changed row names the parent it left.
SELECT w.id, (p.key || '-' || w.number::text)::text AS key
FROM work_items w JOIN projects p ON p.id = w.project_id
WHERE w.id = $1;

-- name: ListLiveItemIDs :many
-- Which of the given items are not deleted. A parent_id pointing at a
-- soft-deleted row (a Fase 1.1 api deleted the parent without detaching its
-- sub-tasks during a rollback window) reads as no parent.
SELECT id FROM work_items WHERE id = ANY(sqlc.arg(ids)::uuid[]) AND deleted_at IS NULL;

-- name: HasLiveChildren :one
-- Whether the item is a parent: it has a sub-task that is not deleted
-- (archived ones count: restoring them must not make two levels).
SELECT EXISTS (SELECT 1 FROM work_items WHERE parent_id = $1 AND deleted_at IS NULL)::boolean AS has_children;

-- name: ListChildrenForUpdate :many
-- The live sub-tasks of a parent being deleted (archived ones included),
-- locked in id order (lock order: project, then items by id). The lean
-- column list of items.Row.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE parent_id = $1 AND deleted_at IS NULL
ORDER BY id
FOR UPDATE;

-- name: DetachChildren :many
-- Releases the live sub-tasks of a parent being deleted: parent_id NULL and a
-- version bump each (the caller locked them with ListChildrenForUpdate).
UPDATE work_items SET parent_id = NULL, version = version + 1, updated_at = now()
WHERE parent_id = $1 AND deleted_at IS NULL
RETURNING id, version, updated_at;

-- name: SoftDeleteItem :one
UPDATE work_items SET deleted_at = now(), version = version + 1, updated_at = now()
WHERE id = $1 RETURNING version;

-- name: GetStatusInfo :one
SELECT project_id, category FROM statuses WHERE id = $1;

-- name: InsertItemAssignee :exec
INSERT INTO work_item_assignees (item_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;

-- name: DeleteItemAssignees :exec
DELETE FROM work_item_assignees WHERE item_id = $1 AND user_id = ANY(sqlc.arg(user_ids)::uuid[]);

-- name: InsertItemLabel :exec
INSERT INTO work_item_labels (item_id, label_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;

-- name: DeleteItemLabels :exec
DELETE FROM work_item_labels WHERE item_id = $1 AND label_id = ANY(sqlc.arg(label_ids)::uuid[]);

-- name: InsertItemFollower :exec
INSERT INTO work_item_followers (item_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING;

-- name: InsertImportedAssignees :exec
-- InsertItemAssignee for many items of an import (items.ImportBatch), as the
-- three below for labels, modules and followers: the arrays run in parallel.
INSERT INTO work_item_assignees (item_id, user_id)
SELECT unnest(sqlc.arg(item_ids)::uuid[]), unnest(sqlc.arg(user_ids)::uuid[]) ON CONFLICT DO NOTHING;

-- name: InsertImportedLabels :exec
INSERT INTO work_item_labels (item_id, label_id)
SELECT unnest(sqlc.arg(item_ids)::uuid[]), unnest(sqlc.arg(label_ids)::uuid[]) ON CONFLICT DO NOTHING;

-- name: InsertImportedModules :exec
INSERT INTO work_item_modules (item_id, module_id)
SELECT unnest(sqlc.arg(item_ids)::uuid[]), unnest(sqlc.arg(module_ids)::uuid[]) ON CONFLICT DO NOTHING;

-- name: InsertImportedFollowers :exec
INSERT INTO work_item_followers (item_id, user_id)
SELECT unnest(sqlc.arg(item_ids)::uuid[]), unnest(sqlc.arg(user_ids)::uuid[]) ON CONFLICT DO NOTHING;

-- name: ListItemAssignees :many
SELECT item_id, user_id FROM work_item_assignees
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[]) ORDER BY item_id, user_id;

-- name: ListItemLabels :many
SELECT l.item_id, l.label_id FROM work_item_labels l
WHERE l.item_id = ANY(sqlc.arg(item_ids)::uuid[]) ORDER BY l.item_id, l.label_id;

-- name: ListLatestConfirmations :many
SELECT DISTINCT ON (item_id) id, item_id, round, status, expires_at, note
FROM confirmations
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[])
ORDER BY item_id, round DESC;

-- name: ListLastRequesterEmails :many
-- updated_at is sent_at once sent, else the row's created_at (stable across retries).
SELECT DISTINCT ON (item_id) item_id, id AS outbox_id, kind, status,
       COALESCE(sent_at, created_at)::timestamptz AS updated_at
FROM email_outbox
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[])
  AND kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
ORDER BY item_id, created_at DESC, id DESC;

-- name: ValidAssignees :many
SELECT u.id FROM users u JOIN projects p ON p.id = sqlc.arg(project_id)
WHERE u.id = ANY(sqlc.arg(user_ids)::uuid[]) AND u.deactivated_at IS NULL
  AND pm_can_view_project(p.id, u.id);

-- name: LabelsInProject :many
SELECT id, name FROM labels WHERE project_id = sqlc.arg(project_id) AND id = ANY(sqlc.arg(label_ids)::uuid[]);

-- name: RevokeRequesterLinks :exec
UPDATE requester_links SET revoked_at = now() WHERE item_id = $1 AND revoked_at IS NULL;

-- name: InsertActivity :one
INSERT INTO activities (id, project_id, item_id, actor_user_id, actor_label, kind, data)
VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING created_at;

-- name: InsertImportedActivities :exec
-- InsertActivity, without data, for many items of an import: one activity
-- of the same kind and actor per item.
INSERT INTO activities (id, project_id, item_id, actor_user_id, actor_label, kind)
SELECT unnest(sqlc.arg(ids)::uuid[]), sqlc.arg(project_id)::uuid, unnest(sqlc.arg(item_ids)::uuid[]),
       sqlc.arg(actor_user_id)::uuid, sqlc.arg(actor_label)::text, sqlc.arg(kind)::text;

-- name: LastRequesterChange :one
-- The newest requester_changed activity of an item (whose name came with which address).
SELECT data FROM activities
WHERE item_id = $1 AND kind = 'requester_changed'
ORDER BY created_at DESC, id DESC LIMIT 1;

-- name: ListItemActivity :many
-- The last 200 rows, oldest first.
SELECT id, item_id, actor_user_id, actor_label, kind, data, created_at FROM (
    SELECT a.id, a.item_id, a.actor_user_id, a.actor_label, a.kind, a.data, a.created_at
    FROM activities a WHERE a.item_id = $1
    ORDER BY a.created_at DESC, a.id DESC LIMIT 200
) t ORDER BY created_at, id;

-- name: GetUserName :one
SELECT name FROM users WHERE id = $1;

-- name: CancelPendingConfirmations :exec
UPDATE confirmations SET status = 'cancelled', resolved_at = now() WHERE item_id = $1 AND status = 'pending';

-- name: CancelUnsentRequesterEmails :exec
-- Run when a task is deleted: its queued/sending requester emails carry a
-- link that was just revoked. SKIP LOCKED: the mail worker locks a sending row
-- BEFORE the project and item rows (outcome tx), so waiting on it here, after
-- them, could deadlock; a row it holds is being recorded as already sent.
-- A sending row mid-SMTP is not locked: marking it failed makes the worker's
-- lease checks fail, so it is skipped or its late outcome ignored.
UPDATE email_outbox
SET status = 'failed', last_error = 'dibatalkan: task dihapus', claim_token = NULL
WHERE id IN (
    SELECT o.id FROM email_outbox o
    WHERE o.item_id = $1
      AND o.status IN ('queued', 'sending')
      AND o.kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
    FOR UPDATE SKIP LOCKED
);
