-- Webhook housekeeping and the step after a database restore (spec §5.9.6,
-- api/internal/webhooks/gap.go). Each webhook is changed by its own short
-- statement under the version read before, so the worker and the admins are
-- never blocked and never overwritten.

-- name: ListWebhookGaps :many
-- The webhooks, in any state, that miss events up to to_seq: the log starts
-- later than right after their cursor, or is empty although the project's seq
-- is ahead. One index probe of project_events per webhook.
SELECT w.id, w.project_id, w.version, w.last_seq, m.to_seq
FROM webhooks w CROSS JOIN LATERAL (
    SELECT (COALESCE((SELECT min(e.seq) FROM project_events e WHERE e.project_id = p.id), p.event_seq + 1) - 1)::bigint AS to_seq
    FROM projects p WHERE p.id = w.project_id
) m
WHERE w.last_seq < m.to_seq;

-- name: RecordWebhookGap :one
-- The events up to to_seq are gone from the log: the cursor moves past them.
-- A gap the receiver was not told about yet grows and keeps the stronger
-- reason: restore, then pruned, then skipped. Used by the worker, which goes
-- on with the returned row, and by housekeeping; version moves, so a worker
-- in the middle of a delivery does not mistake this for another leader.
UPDATE webhooks w SET
    gap_from_seq = CASE WHEN w.gap_notified THEN w.last_seq + 1 ELSE LEAST(w.gap_from_seq, w.last_seq + 1) END,
    gap_to_seq = sqlc.arg(to_seq)::bigint,
    gap_reason = CASE WHEN NOT w.gap_notified AND w.gap_reason = 'restore' THEN 'restore' ELSE 'pruned' END,
    gap_at = sqlc.arg(at), gap_notified = false, last_seq = sqlc.arg(to_seq)::bigint,
    version = w.version + 1, updated_at = now()
FROM projects p, users u
WHERE w.id = sqlc.arg(id) AND w.version = sqlc.arg(version) AND w.last_seq = sqlc.arg(prev)
  AND p.id = w.project_id AND u.id = w.owner_user_id
RETURNING w.id, w.project_id, w.url, w.event_types, w.secret, w.prev_secret, w.prev_secret_until,
    w.state, w.version, w.last_seq, w.attempt, w.failing_since,
    w.gap_from_seq, w.gap_to_seq, w.gap_reason, w.gap_notified, w.gap_at, p.event_seq AS project_seq,
    (u.deactivated_at IS NULL AND pm_can_view_project(w.project_id, u.id))::boolean AS owner_ok;

-- name: PauseWebhooksAfterRestore :execrows
-- Right after BumpAllEventSeqs, in its transaction. Every webhook is
-- paused: the backup may have brought one back that was deleted because its
-- URL leaked. What lies between the restored cursor and the new seq is one
-- gap; restore is the strongest reason, so an earlier gap that was not told
-- yet becomes part of it.
UPDATE webhooks w SET
    state = 'paused', paused_reason = 'restore', attempt = 0, next_attempt_at = NULL, failing_since = NULL,
    gap_from_seq = CASE WHEN w.gap_notified THEN w.last_seq + 1 ELSE LEAST(w.gap_from_seq, w.last_seq + 1) END,
    gap_to_seq = p.event_seq, gap_reason = 'restore', gap_at = now(), gap_notified = false,
    last_seq = p.event_seq, version = w.version + 1, updated_at = now()
FROM projects p WHERE p.id = w.project_id;

-- name: ListRestoredWebhooks :many
SELECT p.key AS project_key, w.url, u.email AS owner_email
FROM webhooks w JOIN projects p ON p.id = w.project_id JOIN users u ON u.id = w.owner_user_id
WHERE w.state = 'paused' AND w.paused_reason = 'restore'
ORDER BY p.key, w.created_at, w.id;

-- name: ListWebhooksWithoutOwner :many
-- Active webhooks whose owner is deactivated or cannot see the project.
SELECT w.id, w.project_id, w.version
FROM webhooks w JOIN users u ON u.id = w.owner_user_id
WHERE w.state = 'active' AND NOT (u.deactivated_at IS NULL AND pm_can_view_project(w.project_id, u.id));

-- name: ListWebhookIDs :many
SELECT id FROM webhooks;

-- name: TrimWebhookDeliveries :execrows
-- Deletes up to batch_size of the attempts of one webhook beyond its newest
-- keep. The ids come from webhook_deliveries_recent_idx and the rows from the
-- primary key: the table is never scanned.
DELETE FROM webhook_deliveries WHERE id = ANY (ARRAY(
    SELECT d.id FROM webhook_deliveries d
    WHERE d.webhook_id = sqlc.arg(webhook_id)
    ORDER BY d.at DESC, d.id DESC
    OFFSET sqlc.arg(keep)::int LIMIT sqlc.arg(batch_size)::int));
