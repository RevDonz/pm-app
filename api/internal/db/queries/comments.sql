-- name: InsertComment :one
INSERT INTO comments (id, item_id, kind, author_user_id, author_label, requester_name, requester_email, body, body_text, to_requester)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING id, item_id, kind, author_user_id, author_label, requester_name, body, body_text, to_requester, requester_email_skipped, version, created_at, edited_at;

-- name: ListItemComments :many
SELECT id, item_id, kind, author_user_id, author_label, requester_name, body, body_text, to_requester, requester_email_skipped, version, created_at, edited_at
FROM comments WHERE item_id = $1 AND deleted_at IS NULL ORDER BY created_at, id;

-- name: GetCommentRef :one
-- Plain read used to resolve the project before locking anything. A comment of a deleted item is not found.
SELECT c.id, c.item_id, w.project_id
FROM comments c JOIN work_items w ON w.id = c.item_id
WHERE c.id = $1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL;

-- name: LockComment :one
SELECT c.id, c.item_id, c.kind, c.author_user_id, c.author_label, c.requester_name, c.body, c.body_text, c.to_requester, c.requester_email_skipped, c.version, c.created_at, c.edited_at
FROM comments c JOIN work_items w ON w.id = c.item_id AND w.deleted_at IS NULL
WHERE c.id = $1 AND c.deleted_at IS NULL FOR UPDATE OF c;

-- name: UpdateCommentBody :one
UPDATE comments SET body = $2, body_text = $3, version = version + 1, edited_at = now()
WHERE id = $1
RETURNING id, item_id, kind, author_user_id, author_label, requester_name, body, body_text, to_requester, requester_email_skipped, version, created_at, edited_at;

-- name: SoftDeleteComment :one
UPDATE comments SET deleted_at = now(), version = version + 1 WHERE id = $1 RETURNING version;

-- name: ListItemFollowerIDs :many
SELECT user_id FROM work_item_followers WHERE item_id = $1 ORDER BY user_id;

-- name: ListCommentMentionedUsers :many
-- Users this comment already notified with kind 'mentioned' (any earlier version of the body).
SELECT DISTINCT user_id FROM notifications
WHERE kind = 'mentioned' AND data->>'comment_id' = sqlc.arg(comment_id)::text;

-- name: InsertImportedComment :exec
-- Used by the Trello importer: created_at is the original comment time.
INSERT INTO comments (id, item_id, kind, author_user_id, author_label, body, body_text, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8);

-- name: InsertImportedComments :batchexec
-- InsertImportedComment for many comments in one round trip (the CSV
-- import, up to 20,000 comments per file).
INSERT INTO comments (id, item_id, kind, author_user_id, author_label, body, body_text, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8);

-- name: MarkCommentEmailSkipped :exec
-- The reply's requester email was skipped by the throttle (workflow
-- mailthrottle.go); the comment DTO shows requester_email_status "skipped".
UPDATE comments SET requester_email_skipped = true WHERE id = $1;
