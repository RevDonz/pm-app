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
