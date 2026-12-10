-- name: EnqueueEmail :execrows
INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (dedupe_key) DO NOTHING;

-- name: ClaimEmails :many
-- Claims due rows (queued, or sending with an expired lease) and leases them for 5 minutes.
UPDATE email_outbox
SET status = 'sending', next_attempt_at = now() + interval '5 minutes'
WHERE id IN (
    SELECT o.id FROM email_outbox o
    WHERE (o.status = 'queued' OR o.status = 'sending') AND o.next_attempt_at <= now()
    ORDER BY o.next_attempt_at
    FOR UPDATE SKIP LOCKED
    LIMIT 20
)
RETURNING id, kind, to_email, subject, html, text, attempts, item_id;

-- name: MarkEmailSent :exec
UPDATE email_outbox
SET status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL
WHERE id = $1;

-- name: MarkEmailAttemptFailed :exec
UPDATE email_outbox
SET status = sqlc.arg(status)::text,
    attempts = attempts + 1,
    last_error = sqlc.arg(last_error)::text,
    next_attempt_at = now() + make_interval(secs => sqlc.arg(delay_seconds)::float8)
WHERE id = sqlc.arg(id);

-- name: ResendEmail :execrows
UPDATE email_outbox
SET status = 'queued', attempts = 0, next_attempt_at = now(), last_error = NULL, sent_at = NULL
WHERE id = $1;
