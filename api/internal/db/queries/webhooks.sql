-- Webhook management (spec §5.9.8). webhooks.secret and prev_secret are
-- never selected here: no row type of this file can leak them.

-- name: GetWebhookProject :one
-- The project (immutable) and the URL, before any lock.
SELECT project_id, url FROM webhooks WHERE id = $1;

-- name: ListWebhooks :many
-- A project's webhooks as WebhookDTO shows them, oldest first; with id, only
-- that one. pending counts the events after the cursor that the webhook
-- forwards: its types (v1_types when it takes all) and, of page.updated, only
-- a new title or parent. It stops at 10 000 and is an upper bound: the worker
-- also skips some events by their item (Intake).
SELECT w.id, w.project_id, w.url, w.description, w.event_types, w.state, w.paused_reason,
       w.owner_user_id, u.name AS owner_name,
       w.last_seq, p.event_seq AS project_seq, pend.n AS pending,
       w.last_status, w.last_error, w.last_delivered_at, w.failing_since, w.next_attempt_at, w.attempt,
       w.gap_from_seq, w.gap_to_seq, w.gap_reason, w.gap_at, w.created_at
FROM webhooks w
JOIN projects p ON p.id = w.project_id
JOIN users u ON u.id = w.owner_user_id
CROSS JOIN LATERAL (
    SELECT count(*)::bigint AS n FROM (
        SELECT 1 FROM project_events e
        WHERE e.project_id = w.project_id AND e.seq > w.last_seq
          AND e.type = ANY (COALESCE(w.event_types, sqlc.arg(v1_types)::text[]))
          AND (e.type <> 'page.updated' OR jsonb_exists_any(e.payload -> 'fields', ARRAY['title', 'parent']))
        LIMIT 10000
    ) x
) pend
WHERE w.project_id = sqlc.arg(project_id)
  AND (sqlc.narg(id)::uuid IS NULL OR w.id = sqlc.narg(id)::uuid)
ORDER BY w.created_at, w.id;

-- name: CountProjectWebhooks :one
SELECT count(*) FROM webhooks WHERE project_id = $1;

-- name: InsertWebhook :exec
-- The cursor starts at the project's current seq: no history is sent. The
-- caller holds the project lock, so event_seq cannot move.
INSERT INTO webhooks (id, project_id, owner_user_id, url, description, secret, event_types, state, last_seq)
SELECT sqlc.arg(id), p.id, sqlc.arg(owner_user_id), sqlc.arg(url), sqlc.narg(description), sqlc.arg(secret),
       sqlc.narg(event_types)::text[], 'active', p.event_seq
FROM projects p WHERE p.id = sqlc.arg(project_id);

-- name: LockWebhook :one
-- Locks the row against the worker, which moves the cursor without the
-- project lock. Lock order: project, then webhook.
SELECT state, owner_user_id FROM webhooks WHERE id = $1 FOR NO KEY UPDATE;

-- name: UpdateWebhookConfig :exec
-- A new url makes the caller the owner (G79): data only ever flows to a
-- destination chosen by the person whose access is checked.
UPDATE webhooks SET
    url = COALESCE(sqlc.narg(url)::text, url),
    owner_user_id = CASE WHEN sqlc.narg(url)::text IS NULL THEN owner_user_id ELSE sqlc.arg(caller)::uuid END,
    description = CASE WHEN sqlc.arg(set_description)::boolean THEN sqlc.narg(description)::text ELSE description END,
    event_types = CASE WHEN sqlc.arg(set_event_types)::boolean THEN sqlc.narg(event_types)::text[] ELSE event_types END,
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id);

-- name: PauseWebhook :exec
UPDATE webhooks SET state = 'paused', paused_reason = 'admin', version = version + 1, updated_at = now()
WHERE id = $1;

-- name: WebhookOwnerEligible :one
-- Whether events of the project may flow to a webhook of this user: an
-- active account that can see the project (pm_can_view_project alone does
-- not look at deactivated_at).
SELECT (u.deactivated_at IS NULL AND pm_can_view_project(sqlc.arg(project_id), u.id))::boolean AS ok
FROM users u WHERE u.id = sqlc.arg(user_id);

-- name: ResumeWebhook :exec
-- Back to active with a clean retry state. from_now moves the cursor to the
-- project's current seq and records the events it passes as a gap. A gap the
-- receiver was not told about yet ends at the cursor, so the new one starts
-- where that one did.
UPDATE webhooks w SET
    state = 'active', paused_reason = NULL, attempt = 0, next_attempt_at = NULL, failing_since = NULL,
    owner_user_id = COALESCE(sqlc.narg(new_owner)::uuid, w.owner_user_id),
    last_seq = CASE WHEN sqlc.arg(from_now)::boolean THEN p.event_seq ELSE w.last_seq END,
    gap_from_seq = CASE WHEN NOT (sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq) THEN w.gap_from_seq
                        WHEN w.gap_notified THEN w.last_seq + 1
                        ELSE LEAST(w.gap_from_seq, w.last_seq + 1) END,
    gap_to_seq = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq THEN p.event_seq ELSE w.gap_to_seq END,
    gap_reason = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq THEN 'skipped' ELSE w.gap_reason END,
    gap_at = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq THEN now() ELSE w.gap_at END,
    gap_notified = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq THEN false ELSE w.gap_notified END,
    version = w.version + 1, updated_at = now()
FROM projects p
WHERE w.id = sqlc.arg(id) AND p.id = w.project_id;

-- name: RotateWebhookSecret :one
-- The old secret keeps signing next to the new one for 24 h, unless immediate.
UPDATE webhooks SET
    prev_secret = CASE WHEN sqlc.arg(immediate)::boolean THEN NULL ELSE secret END,
    prev_secret_until = CASE WHEN sqlc.arg(immediate)::boolean THEN NULL ELSE now() + interval '24 hours' END,
    secret = sqlc.arg(new_secret),
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id)
RETURNING prev_secret_until;

-- name: DeleteWebhook :execrows
DELETE FROM webhooks WHERE id = $1;

-- name: ListWebhookDeliveries :many
SELECT id, delivery_id, seq, event_type, attempt, status, error_kind, error, duration_ms, at
FROM webhook_deliveries WHERE webhook_id = $1
ORDER BY at DESC, id DESC
LIMIT 100;

-- name: ListActiveWebhookProjects :many
SELECT DISTINCT project_id FROM webhooks WHERE state = 'active';
