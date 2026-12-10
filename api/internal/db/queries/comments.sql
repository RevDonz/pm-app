-- name: InsertComment :one
INSERT INTO comments (id, item_id, kind, author_user_id, author_label, requester_name, requester_email, body, body_text, to_requester)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING id, item_id, kind, author_user_id, requester_name, body, body_text, to_requester, version, created_at, edited_at;

-- name: ListItemComments :many
SELECT id, item_id, kind, author_user_id, requester_name, body, body_text, to_requester, version, created_at, edited_at
FROM comments WHERE item_id = $1 AND deleted_at IS NULL ORDER BY created_at, id;

-- name: GetCommentRef :one
-- Plain read used to resolve the project before locking anything. A comment of a deleted item is not found.
SELECT c.id, c.item_id, w.project_id
FROM comments c JOIN work_items w ON w.id = c.item_id
WHERE c.id = $1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL;

-- name: LockComment :one
SELECT id, item_id, kind, author_user_id, requester_name, body, body_text, to_requester, version, created_at, edited_at
FROM comments WHERE id = $1 AND deleted_at IS NULL FOR UPDATE;

-- name: UpdateCommentBody :one
UPDATE comments SET body = $2, body_text = $3, version = version + 1, edited_at = now()
WHERE id = $1
RETURNING id, item_id, kind, author_user_id, requester_name, body, body_text, to_requester, version, created_at, edited_at;

-- name: SoftDeleteComment :one
UPDATE comments SET deleted_at = now(), version = version + 1 WHERE id = $1 RETURNING version;

-- name: ListItemFollowerIDs :many
SELECT user_id FROM work_item_followers WHERE item_id = $1 ORDER BY user_id;
