-- Webhook management (spec §5.9.8). webhooks.secret and prev_secret are
-- never selected here: no row type of this file can leak them.

-- name: GetWebhookProject :one
-- The project (immutable) and the URL, before any lock.
SELECT project_id, url FROM webhooks WHERE id = $1;

-- name: ListWebhooks :many
-- A project's webhooks as WebhookDTO shows them, oldest first, without
-- pending (ListWebhookPending); with id, only that one.
SELECT w.id, w.project_id, w.url, w.description, w.event_types, w.state, w.paused_reason,
       w.owner_user_id, u.name AS owner_name, w.last_seq, p.event_seq AS project_seq,
       w.last_status, w.last_error, w.last_delivered_at, w.failing_since, w.next_attempt_at, w.attempt,
       w.gap_from_seq, w.gap_to_seq, w.gap_reason, w.gap_at, w.created_at
FROM webhooks w
JOIN projects p ON p.id = w.project_id
JOIN users u ON u.id = w.owner_user_id
WHERE w.project_id = sqlc.arg(project_id)
  AND (sqlc.narg(id)::uuid IS NULL OR w.id = sqlc.narg(id)::uuid)
ORDER BY w.created_at, w.id;

-- name: ListWebhookPending :many
-- The events after each webhook's cursor that it forwards: its types
-- (v1_types when it takes all) and, of page.updated, only a new title or
-- parent. Counted up to max_count; an upper bound, as the worker also skips
-- some events by their item (Intake). It may read every event after the
-- cursor, so never run it under the project lock.
SELECT w.id, pend.n
FROM webhooks w
CROSS JOIN LATERAL (
    SELECT count(*)::bigint AS n FROM (
        SELECT 1 FROM project_events e
        WHERE e.project_id = w.project_id AND e.seq > w.last_seq
          AND e.type = ANY (COALESCE(w.event_types, sqlc.arg(v1_types)::text[]))
          AND (e.type <> 'page.updated' OR jsonb_exists_any(e.payload -> 'fields', ARRAY['title', 'parent']))
        LIMIT sqlc.arg(max_count)::int
    ) x
) pend
WHERE w.project_id = sqlc.arg(project_id)
  AND (sqlc.narg(id)::uuid IS NULL OR w.id = sqlc.narg(id)::uuid);

-- name: CountProjectWebhooks :one
SELECT count(*) FROM webhooks WHERE project_id = $1;

-- name: InsertWebhook :exec
-- The cursor starts at the project's current seq: no history is sent. The
-- caller holds the project lock, so event_seq cannot move.
INSERT INTO webhooks (id, project_id, owner_user_id, url, description, secret, event_types, state, last_seq)
SELECT sqlc.arg(id), p.id, sqlc.arg(owner_user_id), sqlc.arg(url), sqlc.narg(description), sqlc.arg(secret),
       sqlc.narg(event_types)::text[], 'active', p.event_seq
FROM projects p WHERE p.id = sqlc.arg(project_id);

-- name: LockWebhookCaller :exec
-- Holds off a password reset or deactivation of the caller (both update the
-- users row) until this change is committed; see webhooks.PauseForReset.
SELECT 1 FROM users WHERE id = $1 FOR SHARE;

-- name: LockWebhook :one
-- Locks the row against the worker, which moves the cursor without the
-- project lock. Lock order: project, the caller's users row, webhook.
SELECT state, owner_user_id, url FROM webhooks WHERE id = $1 FOR NO KEY UPDATE;

-- name: UpdateWebhookConfig :exec
-- A new url makes the caller the owner (G79): data only ever flows to a
-- destination chosen by the person whose access is checked. While active it
-- also forgets the failures of the old one, so it is tried at once; failing
-- and paused keep them until resume.
UPDATE webhooks SET
    url = COALESCE(sqlc.narg(url)::text, url),
    owner_user_id = CASE WHEN sqlc.narg(url)::text IS NULL THEN owner_user_id ELSE sqlc.arg(caller)::uuid END,
    description = CASE WHEN sqlc.arg(set_description)::boolean THEN sqlc.narg(description)::text ELSE description END,
    event_types = CASE WHEN sqlc.arg(set_event_types)::boolean THEN sqlc.narg(event_types)::text[] ELSE event_types END,
    attempt = CASE WHEN sqlc.narg(url)::text IS NOT NULL AND state = 'active' THEN 0 ELSE attempt END,
    next_attempt_at = CASE WHEN sqlc.narg(url)::text IS NOT NULL AND state = 'active' THEN NULL ELSE next_attempt_at END,
    failing_since = CASE WHEN sqlc.narg(url)::text IS NOT NULL AND state = 'active' THEN NULL ELSE failing_since END,
    version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id);

-- name: PauseWebhook :exec
UPDATE webhooks SET state = 'paused', paused_reason = 'admin', version = version + 1, updated_at = now()
WHERE id = $1;

-- name: PauseWebhooksOfOwner :execrows
-- After a password reset (webhooks.PauseForReset). last_seq stays.
UPDATE webhooks SET state = 'paused', paused_reason = 'owner_reset', version = version + 1, updated_at = now()
WHERE owner_user_id = $1 AND state IN ('active', 'failing');

-- name: GetWebhookNoticeRecipient :one
SELECT u.email, pm_can_view_project(sqlc.arg(project_id), u.id)::boolean AS can_view
FROM users u WHERE u.id = sqlc.arg(user_id) AND u.deactivated_at IS NULL;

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
-- where that one did, and keeps a reason that says more than 'skipped'.
UPDATE webhooks w SET
    state = 'active', paused_reason = NULL, attempt = 0, next_attempt_at = NULL, failing_since = NULL,
    owner_user_id = COALESCE(sqlc.narg(new_owner)::uuid, w.owner_user_id),
    last_seq = CASE WHEN sqlc.arg(from_now)::boolean THEN p.event_seq ELSE w.last_seq END,
    gap_from_seq = CASE WHEN NOT (sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq) THEN w.gap_from_seq
                        WHEN w.gap_notified THEN w.last_seq + 1
                        ELSE LEAST(w.gap_from_seq, w.last_seq + 1) END,
    gap_to_seq = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq THEN p.event_seq ELSE w.gap_to_seq END,
    gap_reason = CASE WHEN sqlc.arg(from_now)::boolean AND p.event_seq > w.last_seq
                      AND (w.gap_notified OR w.gap_reason IS NULL) THEN 'skipped' ELSE w.gap_reason END,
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

-- Lookups of the public payload (webhooks.Build, spec §5.9.7): the event's
-- payload holds ids, these give the current names. Every one but
-- ListWebhookUserNames is bound to the event's project, so an id of another
-- project reads as deleted. Users belong to no project: their names are known
-- to every member, and stay known after a member left the project.

-- name: GetWebhookProjectRef :one
SELECT id, key, name FROM projects WHERE id = $1;

-- name: ListWebhookUserNames :many
SELECT id, name FROM users WHERE id = ANY(sqlc.arg(ids)::uuid[]);

-- name: ListWebhookLabelNames :many
SELECT id, name FROM labels WHERE project_id = sqlc.arg(project_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: GetWebhookStatusRef :one
SELECT name, category FROM statuses WHERE project_id = sqlc.arg(project_id) AND id = sqlc.arg(id);

-- name: ListWebhookItemRefs :many
-- Deleted items included. in_intake: the item is in Intake now, was when it
-- was deleted (a delete keeps intake_state), or was at the time of the event
-- (at, seq), because it was accepted later. The accept's own events have its
-- created_at and are not of that time.
--
-- created_at is when a transaction began, so an accept that began before the
-- event but waited for the project lock behind it looks older. Its events'
-- seqs show the real order. A transaction waits 15 s at most, so only an
-- accept of the last minute is looked up that way, and only near the event.
SELECT w.id, (p.key || '-' || w.number::text)::text AS key,
       ((w.intake_state IS NOT NULL AND w.intake_state <> 'accepted')
        OR EXISTS (
            SELECT 1 FROM activities a
            WHERE a.item_id = w.id AND a.kind = 'intake_accepted'
              AND (a.created_at > sqlc.arg(at)::timestamptz
                   OR (a.created_at < sqlc.arg(at)::timestamptz
                       AND a.created_at > sqlc.arg(at)::timestamptz - interval '1 minute'
                       AND EXISTS (
                           SELECT 1 FROM project_events e
                           WHERE e.project_id = w.project_id
                             AND e.seq > sqlc.arg(seq)::bigint AND e.seq <= sqlc.arg(seq)::bigint + 1000
                             AND e.created_at = a.created_at)))
        ))::boolean AS in_intake
FROM work_items w JOIN projects p ON p.id = w.project_id
WHERE w.project_id = sqlc.arg(project_id) AND w.id = ANY(sqlc.arg(ids)::uuid[]);

-- name: GetWebhookCommentKind :one
-- Deleted comments included.
SELECT c.kind FROM comments c JOIN work_items w ON w.id = c.item_id
WHERE c.id = sqlc.arg(id) AND w.project_id = sqlc.arg(project_id);
