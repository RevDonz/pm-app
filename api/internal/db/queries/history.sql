-- name: InsertStatusHistory :execrows
-- One item_status_history row; name and category are copied from the target
-- status so the row stays readable after that status is gone. Returns 0 rows
-- when to_status_id does not exist (RecordStatus treats that as an error).
-- at is now() unless given: only an import writes an original time (G46).
INSERT INTO item_status_history
    (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
SELECT sqlc.arg(id)::uuid, sqlc.arg(project_id)::uuid, sqlc.arg(item_id)::uuid, sqlc.narg(from_status_id)::uuid,
       s.id, s.name, s.category, sqlc.narg(actor_user_id)::uuid, sqlc.arg(source)::text,
       COALESCE(sqlc.narg(at)::timestamptz, now())
FROM statuses s
WHERE s.id = sqlc.arg(to_status_id)::uuid;
