-- name: ResolveRequesterLink :one
-- A public link is valid only while it is not revoked, its item is not
-- deleted and its email is the item's current requester email (citext, so
-- case-insensitive). Plain read: POSTs call it again under the item lock.
SELECT l.item_id
FROM requester_links l
JOIN work_items w ON w.id = l.item_id
WHERE l.token_hash = $1
  AND l.revoked_at IS NULL
  AND w.deleted_at IS NULL
  AND w.requester_email = l.email;

-- name: GetRequesterView :one
-- Only the fields the public requester page may show.
SELECT p.key AS project_key, w.number, w.title, w.completion_note,
       s.name AS status_name, s.category AS status_category
FROM work_items w
JOIN projects p ON p.id = w.project_id
JOIN statuses s ON s.id = w.status_id
WHERE w.id = $1 AND w.deleted_at IS NULL;

-- name: GetLatestConfirmation :one
SELECT id, status FROM confirmations WHERE item_id = $1 ORDER BY round DESC LIMIT 1;

-- name: ListRequesterThread :many
-- Requester comments and member comments sent to the requester, oldest first.
SELECT kind, requester_name, body_text, created_at
FROM comments
WHERE item_id = $1 AND deleted_at IS NULL
  AND (kind = 'requester' OR (kind = 'member' AND to_requester))
ORDER BY created_at, id;

-- name: ListAssigneesAndFollowers :many
-- Who hears about a requester reply: the item's assignees ∪ followers.
SELECT a.user_id FROM work_item_assignees a WHERE a.item_id = sqlc.arg(item_id)::uuid
UNION
SELECT f.user_id FROM work_item_followers f WHERE f.item_id = sqlc.arg(item_id)::uuid
ORDER BY user_id;
