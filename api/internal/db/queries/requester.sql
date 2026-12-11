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
-- Only the fields the public requester page may show (the status category,
-- not the project's own status name).
SELECT p.key AS project_key, w.number, w.title, w.completion_note,
       s.category AS status_category
FROM work_items w
JOIN projects p ON p.id = w.project_id
JOIN statuses s ON s.id = w.status_id
WHERE w.id = $1 AND w.deleted_at IS NULL;

-- name: GetLatestConfirmation :one
SELECT id, status, expires_at FROM confirmations WHERE item_id = $1 ORDER BY round DESC LIMIT 1;

-- name: ListRequesterThread :many
-- Comments of the item's current requester (citext match, so a previous
-- requester's name and text never show) and member comments sent to the
-- requester (they have no recipient column), oldest first.
SELECT c.kind, c.requester_name, c.body_text, c.created_at
FROM comments c
JOIN work_items w ON w.id = c.item_id
WHERE c.item_id = $1 AND c.deleted_at IS NULL
  AND ((c.kind = 'requester' AND c.requester_email = w.requester_email)
       OR (c.kind = 'member' AND c.to_requester))
ORDER BY c.created_at, c.id;

-- name: ListAssigneesAndFollowers :many
-- Who hears about a requester reply: the item's assignees ∪ followers.
SELECT a.user_id FROM work_item_assignees a WHERE a.item_id = sqlc.arg(item_id)::uuid
UNION
SELECT f.user_id FROM work_item_followers f WHERE f.item_id = sqlc.arg(item_id)::uuid
ORDER BY user_id;
