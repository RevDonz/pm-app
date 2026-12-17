-- name: ResolveRequesterLink :one
-- A public link is valid only while it is not revoked, its item is not
-- deleted and its email is one of the item's current requesters (citext, so
-- case-insensitive). Plain read: POSTs call it again under the item lock.
SELECT l.item_id, r.name AS requester_name, r.email::text AS requester_email
FROM requester_links l
JOIN work_items w ON w.id = l.item_id
JOIN item_requesters r ON r.item_id = l.item_id AND r.email = l.email
WHERE l.token_hash = $1
  AND l.revoked_at IS NULL
  AND w.deleted_at IS NULL;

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
-- The one shared thread: comments of any of the item's current requesters
-- (citext match, so a removed requester's name and text never show) and
-- member comments sent to the requesters (they have no recipient column),
-- oldest first. author_email is the requester's, for "mine" on the page only.
SELECT c.kind, c.requester_name, COALESCE(c.requester_email::text, '') AS author_email, c.body_text, c.created_at
FROM comments c
WHERE c.item_id = $1 AND c.deleted_at IS NULL
  AND ((c.kind = 'requester' AND EXISTS (
          SELECT 1 FROM item_requesters r WHERE r.item_id = c.item_id AND r.email = c.requester_email))
       OR (c.kind = 'member' AND c.to_requester))
ORDER BY c.created_at, c.id;

-- name: ListAssigneesAndFollowers :many
-- Who hears about a requester reply: the item's assignees ∪ followers.
SELECT a.user_id FROM work_item_assignees a WHERE a.item_id = sqlc.arg(item_id)::uuid
UNION
SELECT f.user_id FROM work_item_followers f WHERE f.item_id = sqlc.arg(item_id)::uuid
ORDER BY user_id;

-- name: ListItemRequesters :many
-- The requesters of the items, first one first.
SELECT id, item_id, name, email::text AS email, position FROM item_requesters
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[])
ORDER BY item_id, position, created_at, id;

-- name: InsertItemRequester :exec
INSERT INTO item_requesters (id, item_id, name, email, position) VALUES ($1, $2, $3, $4, $5);

-- name: UpdateItemRequester :exec
UPDATE item_requesters SET name = $3, position = $4 WHERE item_id = $1 AND email = $2;

-- name: DeleteItemRequester :exec
DELETE FROM item_requesters WHERE item_id = $1 AND email = $2;

-- name: DeleteConfirmationAcksOf :exec
-- A removed requester's answer in the item's pending round no longer counts.
DELETE FROM confirmation_acks a USING confirmations c
WHERE a.confirmation_id = c.id AND c.item_id = $1 AND c.status = 'pending' AND a.email = $2;

-- name: RevokeRequesterLinksFor :exec
UPDATE requester_links SET revoked_at = now() WHERE item_id = $1 AND email = $2 AND revoked_at IS NULL;

-- name: InsertConfirmationAck :execrows
INSERT INTO confirmation_acks (confirmation_id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING;

-- name: ListConfirmationAcks :many
SELECT email::text AS email FROM confirmation_acks WHERE confirmation_id = $1;

-- name: ListWaitingRequesters :many
-- The requesters who have not confirmed in the round, in list order.
SELECT r.name, r.email::text AS email FROM item_requesters r
WHERE r.item_id = sqlc.arg(item_id)
  AND NOT EXISTS (SELECT 1 FROM confirmation_acks a WHERE a.confirmation_id = sqlc.arg(confirmation_id) AND a.email = r.email)
ORDER BY r.position, r.created_at, r.id;

-- name: ListLatestConfirmationAcks :many
-- Who confirmed in each item's latest round (for the panel's progress).
SELECT l.item_id, a.email::text AS email FROM (
    SELECT DISTINCT ON (item_id) id, item_id FROM confirmations
    WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[]) ORDER BY item_id, round DESC
) l JOIN confirmation_acks a ON a.confirmation_id = l.id;

-- name: ListLastEmailPerRequester :many
-- The latest requester-facing outbox row for each address of the items.
SELECT DISTINCT ON (item_id, to_email) item_id, to_email::text AS to_email, id AS outbox_id, kind, status,
       COALESCE(sent_at, created_at)::timestamptz AS updated_at
FROM email_outbox
WHERE item_id = ANY(sqlc.arg(item_ids)::uuid[])
  AND kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
ORDER BY item_id, to_email, created_at DESC, id DESC;

-- name: ListFailedLastEmails :many
-- Per address, the latest requester-facing row, when it failed. Plain read.
SELECT id, to_email::text AS to_email, html FROM (
    SELECT DISTINCT ON (to_email) id, to_email, status, html, created_at FROM email_outbox
    WHERE item_id = sqlc.arg(item_id) AND kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
    ORDER BY to_email, created_at DESC, id DESC
) t WHERE status = 'failed' ORDER BY created_at, id;

-- name: ListRequestersNeedingLink :many
-- The requesters of the items' PENDING round who have not confirmed and hold
-- no live link made for it (not revoked, created at or after the round; the
-- round's emails mint their links in the transaction that creates it, or
-- later). Emails and links of earlier rounds or other kinds do not count.
SELECT r.item_id, r.email::text AS email FROM item_requesters r
JOIN confirmations c ON c.item_id = r.item_id AND c.status = 'pending'
WHERE r.item_id = ANY(sqlc.arg(item_ids)::uuid[])
  AND NOT EXISTS (SELECT 1 FROM confirmation_acks a WHERE a.confirmation_id = c.id AND a.email = r.email)
  AND NOT EXISTS (SELECT 1 FROM requester_links l
                  WHERE l.item_id = r.item_id AND l.email = r.email AND l.revoked_at IS NULL AND l.created_at >= c.created_at);
