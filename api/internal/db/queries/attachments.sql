-- name: CountItemAttachments :one
-- The number of attachments of an item (the 50-per-task cap). Under the item
-- lock in the upload transaction, so concurrent uploads cannot both pass.
SELECT count(*)::int AS n FROM attachments WHERE item_id = $1;

-- name: ListAttachmentCounts :many
-- Attachment counts of a batch of items (items.assemble); items without
-- attachments have no row.
SELECT item_id, count(*)::int AS n
FROM attachments
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[])
GROUP BY item_id;

-- name: InsertAttachment :one
INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type,
                         size_bytes, sha256, storage_key, thumb_key, width, height)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
RETURNING created_at;

-- name: ProjectIsArchived :one
-- Whether the project is archived (uploads refuse it before streaming; T19
-- moves the in-transaction check into mutation.RequireWrite).
SELECT (archived_at IS NOT NULL)::boolean AS archived FROM projects WHERE id = $1;

-- name: UserIsActive :one
-- Whether the user may still write: an upload's session was checked before
-- a possibly long stream, so the recording transaction asks again.
SELECT (deactivated_at IS NULL)::boolean AS active FROM users WHERE id = $1;

-- name: ListItemAttachments :many
-- The attachments of a live item in upload order (GET /items/{id}/attachments).
SELECT id, item_id, file_name, content_type, size_bytes, width, height,
       (thumb_key IS NOT NULL)::boolean AS has_preview, uploader_user_id, created_at
FROM attachments
WHERE item_id = $1
ORDER BY created_at, id;

-- name: GetAttachmentForServe :one
-- One attachment of a live item, with what serving needs. A soft-deleted item
-- yields no row (the same 404 as a missing attachment).
SELECT a.project_id, a.file_name, a.content_type, a.sha256, a.storage_key, a.thumb_key
FROM attachments a
JOIN work_items i ON i.id = a.item_id AND i.deleted_at IS NULL
WHERE a.id = $1;

-- name: GetAttachmentItem :one
-- Resolves an attachment to its item before any lock is taken (the item of an
-- attachment never changes).
SELECT a.item_id, a.project_id
FROM attachments a
JOIN work_items i ON i.id = a.item_id AND i.deleted_at IS NULL
WHERE a.id = $1;

-- name: LockAttachment :one
-- Under the project and item locks: the row to delete.
SELECT id, item_id, project_id, file_name, storage_key, thumb_key, uploader_user_id, size_bytes, created_at
FROM attachments WHERE id = $1 FOR UPDATE;

-- name: DeleteAttachment :exec
DELETE FROM attachments WHERE id = $1;

-- name: RecordDeletedAttachment :exec
-- The blobs of a deleted row wait in deleted_attachments for the sweep's
-- 24-hour grace; deleted_at is the moment of this call. Who uploaded how much
-- and when stays, for the uploader's rolling 24 h quota.
INSERT INTO deleted_attachments (storage_key, thumb_key, uploader_user_id, size_bytes, uploaded_at)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (storage_key) DO NOTHING;

-- name: MoveItemAttachmentsToDeleted :execrows
-- Deleting a task: its attachment rows become deleted_attachments rows in the
-- same transaction (the blobs stay for the sweep).
WITH gone AS (
    DELETE FROM attachments WHERE item_id = $1
    RETURNING storage_key, thumb_key, uploader_user_id, size_bytes, created_at
)
INSERT INTO deleted_attachments (storage_key, thumb_key, uploader_user_id, size_bytes, uploaded_at)
SELECT storage_key, thumb_key, uploader_user_id, size_bytes, created_at FROM gone
ON CONFLICT (storage_key) DO NOTHING;

-- name: MoveDeletedItemsAttachments :execrows
-- The sweep's safety net: rows left on soft-deleted tasks (a deleter that did
-- not call DeleteForItem, an older api) move to deleted_attachments, at most
-- sqlc.arg(batch) per call.
WITH victim AS (
    SELECT a.id FROM attachments a
    JOIN work_items i ON i.id = a.item_id AND i.deleted_at IS NOT NULL
    ORDER BY a.id
    LIMIT sqlc.arg(batch)::int
    FOR UPDATE OF a SKIP LOCKED
), gone AS (
    DELETE FROM attachments a USING victim v WHERE a.id = v.id
    RETURNING a.storage_key, a.thumb_key, a.uploader_user_id, a.size_bytes, a.created_at
)
INSERT INTO deleted_attachments (storage_key, thumb_key, uploader_user_id, size_bytes, uploaded_at)
SELECT storage_key, thumb_key, uploader_user_id, size_bytes, created_at FROM gone
ON CONFLICT (storage_key) DO NOTHING;

-- name: ClassifyBlobKeys :many
-- For a batch of stored keys: whether any attachment row references it as
-- storage_key or thumb_key, and when it was recorded as deleted (null: never).
-- One statement, so one snapshot: a key is referenced or already recorded,
-- never neither because a delete committed in between. Set-based: each table
-- is read once per batch (storage_key by its unique index; thumb_key, which
-- has no index, by one scan), never once per key.
WITH ref AS (
    SELECT storage_key AS key FROM attachments WHERE storage_key = ANY(sqlc.arg(keys)::text[])
    UNION
    SELECT thumb_key FROM attachments WHERE thumb_key = ANY(sqlc.arg(keys)::text[])
), del AS (
    SELECT key, min(deleted_at) AS deleted_at FROM (
        SELECT storage_key AS key, deleted_at FROM deleted_attachments WHERE storage_key = ANY(sqlc.arg(keys)::text[])
        UNION ALL
        SELECT thumb_key, deleted_at FROM deleted_attachments WHERE thumb_key = ANY(sqlc.arg(keys)::text[])
    ) d GROUP BY key
)
SELECT k.key::text AS key,
       (ref.key IS NOT NULL)::boolean AS referenced,
       del.deleted_at::timestamptz AS deleted_at
FROM unnest(sqlc.arg(keys)::text[]) AS k(key)
LEFT JOIN ref ON ref.key = k.key
LEFT JOIN del ON del.key = k.key;

-- name: ListExpiredDeletedAttachments :many
-- Rows whose grace ended, oldest first.
SELECT storage_key, thumb_key FROM deleted_attachments
WHERE deleted_at < sqlc.arg(before)::timestamptz
ORDER BY deleted_at, storage_key
LIMIT sqlc.arg(batch)::int;

-- name: DeleteDeletedAttachments :exec
DELETE FROM deleted_attachments WHERE storage_key = ANY(sqlc.arg(keys)::text[]);

-- name: SumProjectAttachmentBytes :one
-- The bytes of a project's attachments (the per-project quota). In the
-- upload transaction it runs under the project lock, which every insert of
-- the project takes first, so two uploads cannot both pass.
SELECT COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM attachments WHERE project_id = $1;

-- name: SumUserUploadBytesSince :one
-- The bytes a user uploaded since sqlc.arg(since), deleted attachments
-- included (their blobs stay on disk for the sweep's grace): the rolling
-- 24 h quota. In the upload transaction it runs under LockUserUploads.
SELECT (COALESCE((SELECT sum(size_bytes) FROM attachments
                  WHERE uploader_user_id = sqlc.arg(user_id)::uuid AND created_at > sqlc.arg(since)::timestamptz), 0)
      + COALESCE((SELECT sum(size_bytes) FROM deleted_attachments
                  WHERE uploader_user_id = sqlc.arg(user_id)::uuid AND uploaded_at > sqlc.arg(since)::timestamptz), 0))::bigint AS bytes;

-- name: LockUserUploads :exec
-- Serialises the recording transactions of one uploader across projects, so
-- the per-user quota is checked and the row inserted under one lock. Taken
-- last (after the project and item locks), and nothing else takes it.
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, hashtext(sqlc.arg(user_id)::uuid::text));
