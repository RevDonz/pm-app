-- name: ListSearchItems :many
-- The lean rows (items.Row, struct conversion: keep this column list equal to
-- GetItem's) of the items one search returned. Not deleted; archived and
-- intake rows are included, the search's scope chose them. Visibility was
-- decided by searchSQL (internal/search/query.go) in the same REPEATABLE READ
-- transaction; ids never come from the client.
SELECT id, project_id, number, type, title, (description_text <> '')::boolean AS has_description, description_rev,
       status_id, priority, sort_key, due_date, created_by, requester_name, requester_email, completion_note,
       bug_severity, bug_app_version, bug_environment, bug_steps, version, created_at, updated_at,
       archived_at, unarchived_at, intake_state, intake_snoozed_until,
       start_date, estimate_points, parent_id, cycle_id
FROM work_items
WHERE id = ANY(sqlc.arg(ids)::uuid[]) AND deleted_at IS NULL;
