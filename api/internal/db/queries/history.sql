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

-- name: InsertImportedStatusHistory :execrows
-- InsertStatusHistory for many items of an import in one statement
-- (items.ImportBatch): the same columns and the same copy of the target
-- status's name and category; fewer rows than ids when a to_status_id does
-- not exist. The arrays run in parallel; a nil uuid in from_status_ids is
-- NULL, a NULL in ats is now().
INSERT INTO item_status_history
    (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
SELECT h.id, sqlc.arg(project_id)::uuid, h.item_id, NULLIF(h.from_status_id, '00000000-0000-0000-0000-000000000000'::uuid),
       s.id, s.name, s.category, sqlc.arg(actor_user_id)::uuid, sqlc.arg(source)::text, COALESCE(h.at, now())
FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS id, unnest(sqlc.arg(item_ids)::uuid[]) AS item_id,
             unnest(sqlc.arg(from_status_ids)::uuid[]) AS from_status_id,
             unnest(sqlc.arg(to_status_ids)::uuid[]) AS to_status_id,
             unnest(sqlc.arg(ats)::timestamptz[]) AS at) h
JOIN statuses s ON s.id = h.to_status_id;
