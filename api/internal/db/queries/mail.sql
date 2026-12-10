-- name: EnqueueEmail :execrows
INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (dedupe_key) DO NOTHING;

-- name: ClaimEmails :many
-- Claims due rows (queued, or sending with an expired lease), stamps them with
-- claim_token and leases them for 5 minutes.
UPDATE email_outbox
SET status = 'sending', claim_token = sqlc.arg(claim_token)::uuid, next_attempt_at = now() + interval '5 minutes'
WHERE id IN (
    SELECT o.id FROM email_outbox o
    WHERE (o.status = 'queued' OR o.status = 'sending') AND o.next_attempt_at <= now()
    ORDER BY o.next_attempt_at
    FOR UPDATE SKIP LOCKED
    LIMIT 20
)
RETURNING id, kind, to_email, subject, html, text, attempts, item_id;

-- name: ExtendEmailLease :execrows
-- Re-extends the lease just before sending; 0 rows means another worker owns the row now.
UPDATE email_outbox
SET next_attempt_at = now() + interval '5 minutes'
WHERE id = $1 AND status = 'sending' AND claim_token = $2;

-- name: MarkEmailSent :execrows
-- A delivered body is replaced by @redacted: its links carry raw tokens (spec
-- §8.3 keeps only hashes at rest). Failed rows keep theirs so Resend works.
UPDATE email_outbox
SET status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL, claim_token = NULL,
    html = sqlc.arg(redacted)::text, text = sqlc.arg(redacted)::text
WHERE id = sqlc.arg(id) AND status = 'sending' AND claim_token = sqlc.arg(claim_token)::uuid;

-- name: MarkEmailAttemptFailed :execrows
UPDATE email_outbox
SET status = sqlc.arg(status)::text,
    attempts = attempts + 1,
    last_error = sqlc.arg(last_error)::text,
    next_attempt_at = now() + make_interval(secs => sqlc.arg(delay_seconds)::float8),
    claim_token = NULL
WHERE id = sqlc.arg(id) AND status = 'sending' AND claim_token = sqlc.arg(claim_token)::uuid;

-- name: ResendEmail :execrows
UPDATE email_outbox
SET status = 'queued', attempts = 0, next_attempt_at = now(), last_error = NULL, sent_at = NULL, claim_token = NULL
WHERE id = $1;

-- name: PruneSentEmails :execrows
-- Deletes up to @batch_size sent rows delivered before @cutoff, except an
-- item's latest requester email: it backs the item's requester.last_email, and
-- without it an older failed row would surface there (and be resendable).
DELETE FROM email_outbox
WHERE id IN (
    SELECT o.id FROM email_outbox o
    WHERE o.status = 'sent' AND o.sent_at < sqlc.arg(cutoff)::timestamptz
      AND NOT (
        o.item_id IS NOT NULL
        AND o.kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
        AND o.id = (
            SELECT l.id FROM email_outbox l
            WHERE l.item_id = o.item_id
              AND l.kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT 1
        )
      )
    LIMIT sqlc.arg(batch_size)::int
);
