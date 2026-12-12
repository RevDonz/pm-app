-- The webhook delivery worker (spec §5.9.3, api/internal/webhooks/worker.go).
-- Two queries here return the signing secrets, which nothing else does: their
-- rows are copied into webhooks.hook and never logged or serialised.
--
-- "version" moves with every change an admin makes (and every change of
-- state), never with the worker's own cursor and retry writes. Each result is
-- written only while the webhook is active and has the version the delivery
-- was made under, so a pause, a resume or a new URL is never overwritten.
-- Whoever else moves last_seq must bump version too: an unexpected last_seq
-- under an unchanged version means another worker delivers, and this one
-- steps down.

-- name: ListDueWebhooks :many
-- The active webhooks with something to send, the longest not served first.
-- A scan of a small table (at most 10 webhooks per project).
SELECT w.id, w.project_id, w.version, w.avg_duration_ms, w.attempt
FROM webhooks w JOIN projects p ON p.id = w.project_id
WHERE w.state = 'active' AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= sqlc.arg(now)::timestamptz)
  AND (p.event_seq > w.last_seq OR NOT w.gap_notified)
ORDER BY w.last_round_at NULLS FIRST, w.id;

-- name: NextWebhookRetry :one
-- When the next scheduled retry is due, NULL when none is.
SELECT min(next_attempt_at)::timestamptz AS at FROM webhooks
WHERE state = 'active' AND next_attempt_at > sqlc.arg(now)::timestamptz;

-- name: BeginWebhookRound :one
-- Puts the webhook at the end of the queue and returns it, unless it is no
-- longer active.
UPDATE webhooks w SET last_round_at = sqlc.arg(now)::timestamptz
FROM projects p, users u
WHERE w.id = sqlc.arg(id) AND w.state = 'active' AND p.id = w.project_id AND u.id = w.owner_user_id
RETURNING w.id, w.project_id, w.url, w.event_types, w.secret, w.prev_secret, w.prev_secret_until,
    w.state, w.version, w.last_seq, w.attempt, w.failing_since,
    w.gap_from_seq, w.gap_to_seq, w.gap_reason, w.gap_notified, w.gap_at, p.event_seq AS project_seq,
    (u.deactivated_at IS NULL AND pm_can_view_project(w.project_id, u.id))::boolean AS owner_ok;

-- name: GetWebhookForDelivery :one
-- The webhook as it is right before a POST, in any state.
SELECT w.id, w.project_id, w.url, w.event_types, w.secret, w.prev_secret, w.prev_secret_until,
    w.state, w.version, w.last_seq, w.attempt, w.failing_since,
    w.gap_from_seq, w.gap_to_seq, w.gap_reason, w.gap_notified, w.gap_at, p.event_seq AS project_seq,
    (u.deactivated_at IS NULL AND pm_can_view_project(w.project_id, u.id))::boolean AS owner_ok
FROM webhooks w JOIN projects p ON p.id = w.project_id JOIN users u ON u.id = w.owner_user_id
WHERE w.id = $1;

-- name: InsertWebhookDelivery :execrows
-- One attempt in the delivery log; nothing when the webhook was deleted
-- meanwhile. attempt 0: the event was skipped without a request. It takes
-- the row lock of the UPDATE that follows it: the weaker lock of the foreign
-- key alone would deadlock with an admin's LockWebhook and DeleteWebhook.
INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, seq, event_type, attempt, status, error_kind, error, duration_ms, at)
SELECT sqlc.arg(id), w.id, sqlc.arg(delivery_id), sqlc.narg(seq), sqlc.arg(event_type), sqlc.arg(attempt),
       sqlc.narg(status), sqlc.narg(error_kind), sqlc.narg(error), sqlc.arg(duration_ms), sqlc.arg(at)
FROM webhooks w WHERE w.id = sqlc.arg(webhook_id) FOR NO KEY UPDATE;

-- name: AdvanceWebhookCursor :execrows
-- Past events this webhook does not forward, without a POST. Progress also
-- ends a fault on our side (NoteWebhookStalled).
UPDATE webhooks SET last_seq = sqlc.arg(to_seq), last_error = NULLIF(last_error, sqlc.arg(stalled)::text)
WHERE id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version) AND last_seq = sqlc.arg(prev);

-- name: RecordWebhookSuccess :execrows
-- A 2xx. The mean covers the last 20 attempts, the one just inserted
-- included. The first event delivered after a notified gap ends the gap.
UPDATE webhooks w SET
    last_seq = sqlc.arg(to_seq), attempt = 0, next_attempt_at = NULL, failing_since = NULL,
    last_status = sqlc.arg(status), last_error = NULL, last_delivered_at = sqlc.arg(at),
    avg_duration_ms = (SELECT avg(d.duration_ms)::int FROM (
        SELECT duration_ms FROM webhook_deliveries
        WHERE webhook_id = w.id AND seq IS NOT NULL AND webhook_deliveries.attempt > 0 ORDER BY at DESC LIMIT 20) d),
    gap_from_seq = CASE WHEN gap_notified THEN NULL ELSE gap_from_seq END,
    gap_to_seq = CASE WHEN gap_notified THEN NULL ELSE gap_to_seq END,
    gap_reason = CASE WHEN gap_notified THEN NULL ELSE gap_reason END,
    gap_at = CASE WHEN gap_notified THEN NULL ELSE gap_at END
WHERE w.id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version) AND last_seq = sqlc.arg(prev);

-- name: RecordWebhookGapSuccess :execrows
-- A 2xx for webhook.gap: notified only if the gap is still the one sent. The
-- gap stays visible until the next event is delivered.
UPDATE webhooks w SET
    gap_notified = true, attempt = 0, next_attempt_at = NULL, failing_since = NULL,
    last_status = sqlc.arg(status), last_error = NULL, last_delivered_at = sqlc.arg(at),
    avg_duration_ms = (SELECT avg(d.duration_ms)::int FROM (
        SELECT duration_ms FROM webhook_deliveries
        WHERE webhook_id = w.id AND seq IS NOT NULL AND webhook_deliveries.attempt > 0 ORDER BY at DESC LIMIT 20) d)
WHERE w.id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version) AND last_seq = sqlc.arg(prev)
  AND gap_from_seq = sqlc.arg(gap_from)::bigint AND gap_to_seq = sqlc.arg(gap_to)::bigint AND gap_reason = sqlc.arg(gap_reason)::text;

-- name: RecordWebhookFailure :execrows
-- A failed attempt: to_seq covers only events skipped before the failed one.
-- state stays active with a next attempt, or ends as failing or paused.
UPDATE webhooks w SET
    last_seq = sqlc.arg(to_seq), attempt = sqlc.arg(attempt), next_attempt_at = sqlc.narg(next_attempt_at),
    failing_since = sqlc.arg(failing_since), last_status = sqlc.narg(status), last_error = sqlc.arg(error)::text,
    state = sqlc.arg(state)::text, paused_reason = sqlc.narg(paused_reason),
    version = CASE WHEN sqlc.arg(state)::text = 'active' THEN version ELSE version + 1 END,
    updated_at = CASE WHEN sqlc.arg(state)::text = 'active' THEN updated_at ELSE now() END,
    avg_duration_ms = (SELECT avg(d.duration_ms)::int FROM (
        SELECT duration_ms FROM webhook_deliveries
        WHERE webhook_id = w.id AND seq IS NOT NULL AND webhook_deliveries.attempt > 0 ORDER BY at DESC LIMIT 20) d)
WHERE w.id = sqlc.arg(id) AND w.state = 'active' AND version = sqlc.arg(version) AND last_seq = sqlc.arg(prev);

-- name: RecordWebhookGap :execrows
-- The events up to to_seq are gone from the log (pruned): the cursor moves
-- past them. A gap the receiver was not told about yet grows; 'restore' says
-- more than 'pruned' and stays.
UPDATE webhooks SET
    gap_from_seq = CASE WHEN gap_notified THEN last_seq + 1 ELSE LEAST(gap_from_seq, last_seq + 1) END,
    gap_to_seq = sqlc.arg(to_seq)::bigint,
    gap_reason = CASE WHEN NOT gap_notified AND gap_reason = 'restore' THEN 'restore' ELSE 'pruned' END,
    gap_at = sqlc.arg(at), gap_notified = false, last_seq = sqlc.arg(to_seq)::bigint
WHERE id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version) AND last_seq = sqlc.arg(prev);

-- name: NoteWebhookStalled :execrows
-- Shows a fault on our side that does not go away. It is no attempt and no
-- change of state: version, cursor and retry schedule stay.
UPDATE webhooks SET last_error = sqlc.arg(error)::text
WHERE id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version);

-- name: WebhookMayPing :one
-- Whether the owner is active and can see the project.
SELECT (u.deactivated_at IS NULL AND pm_can_view_project(w.project_id, u.id))::boolean AS ok
FROM webhooks w JOIN users u ON u.id = w.owner_user_id
WHERE w.id = $1;

-- name: MarkWebhookOwnerLost :execrows
UPDATE webhooks SET state = 'owner_lost', version = version + 1, updated_at = now()
WHERE id = sqlc.arg(id) AND state = 'active' AND version = sqlc.arg(version);

-- name: ClearExpiredWebhookSecrets :execrows
-- Of every webhook, whatever its state. An expired one is not used for
-- signing anyway (webhooks.SigningSecrets).
UPDATE webhooks SET prev_secret = NULL, prev_secret_until = NULL
WHERE prev_secret_until <= sqlc.arg(now)::timestamptz;
