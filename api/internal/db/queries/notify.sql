-- name: GetNotifyItem :one
SELECT w.id, w.project_id, w.title, p.key AS project_key, w.number
FROM work_items w JOIN projects p ON p.id = w.project_id
WHERE w.id = $1 AND w.deleted_at IS NULL;

-- name: ListActiveRecipients :many
SELECT id, email, email_notify_kinds FROM users
WHERE id = ANY(sqlc.arg(user_ids)::uuid[]) AND deactivated_at IS NULL;

-- name: InsertNotification :one
-- Exactly one of item_id and page_id is set (notifications_target_check).
-- editor_ids is for page mentions only (the limit counts by it).
INSERT INTO notifications (id, user_id, item_id, page_id, kind, actor_user_id, actor_label, data, editor_ids)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING created_at;

-- name: ListNotifications :many
-- Own rows only. A notification targets an item or a page (0027); rows whose
-- target is deleted, or whose project the user can no longer view, are hidden.
SELECT n.id, n.item_id, w.number AS item_number, w.title AS item_title,
       n.page_id, pg.title AS page_title, (CASE WHEN p.is_system THEN '' ELSE p.key END)::text AS project_key,
       n.kind, n.actor_label, n.data, n.created_at, n.read_at,
       COALESCE(left(c.body_text, 200), '')::text AS excerpt
FROM notifications n
LEFT JOIN work_items w ON w.id = n.item_id
LEFT JOIN pages pg ON pg.id = n.page_id
JOIN projects p ON p.id = COALESCE(w.project_id, pg.project_id)
JOIN pm_visible_project_ids(sqlc.arg(user_id)) v ON v.project_id = p.id
LEFT JOIN comments c ON c.id = CASE WHEN n.data->>'comment_id' ~ '^[0-9a-f-]{36}$' THEN (n.data->>'comment_id')::uuid END
                    AND c.deleted_at IS NULL
WHERE n.user_id = sqlc.arg(user_id)
  AND NOT (p.is_system AND w.id IS NOT NULL)
  AND ((w.id IS NOT NULL AND w.deleted_at IS NULL) OR (pg.id IS NOT NULL AND pg.deleted_at IS NULL))
  AND (NOT sqlc.arg(unread_only)::boolean OR n.read_at IS NULL)
  AND (sqlc.narg(before)::timestamptz IS NULL OR n.created_at < sqlc.narg(before)::timestamptz)
  AND (sqlc.narg(cursor_at)::timestamptz IS NULL
       OR (n.created_at, n.id) < (sqlc.narg(cursor_at)::timestamptz, sqlc.narg(cursor_id)::uuid))
ORDER BY n.created_at DESC, n.id DESC
LIMIT sqlc.arg(max_rows);

-- name: CountUnreadNotifications :one
-- The same rows as ListNotifications with unread_only: the badge always
-- equals the unread rows the list shows.
SELECT count(*) FROM notifications n
LEFT JOIN work_items w ON w.id = n.item_id
LEFT JOIN pages pg ON pg.id = n.page_id
JOIN projects p ON p.id = COALESCE(w.project_id, pg.project_id)
JOIN pm_visible_project_ids($1) v ON v.project_id = p.id
WHERE n.user_id = $1 AND n.read_at IS NULL
  AND NOT (p.is_system AND w.id IS NOT NULL)
  AND ((w.id IS NOT NULL AND w.deleted_at IS NULL) OR (pg.id IS NOT NULL AND pg.deleted_at IS NULL));

-- name: MarkNotificationsRead :exec
UPDATE notifications SET read_at = now()
WHERE user_id = sqlc.arg(user_id) AND read_at IS NULL AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: MarkAllNotificationsRead :exec
UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL;
