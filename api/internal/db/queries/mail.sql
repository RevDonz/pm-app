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
RETURNING id, kind, to_email, dedupe_key, subject, html, text, attempts, item_id;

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

-- name: NotificationEmailBlock :one
-- Send-time re-check for a notification email: why it must not go out now, or ''.
-- No row = the notification is gone (user or item deleted, cascade). Plain
-- reads, no locks (the worker already holds the outbox row).
SELECT (CASE
    WHEN i.deleted_at IS NOT NULL THEN 'task dihapus'
    WHEN u.deactivated_at IS NOT NULL THEN 'penerima nonaktif'
    WHEN NOT pm_can_view_project(i.project_id, u.id) THEN 'penerima tidak lagi bisa melihat proyek'
    WHEN NOT (n.kind = ANY(u.email_notify_kinds)) THEN 'jenis email dimatikan'
    -- The body was rendered at enqueue: a comment deleted since must not go out.
    -- The CASE guards the cast (AND does not promise evaluation order).
    WHEN n.data->>'comment_id' ~ '^[0-9a-f-]{36}$' AND NOT EXISTS (
        SELECT 1 FROM comments c
        WHERE c.id = CASE WHEN n.data->>'comment_id' ~ '^[0-9a-f-]{36}$' THEN (n.data->>'comment_id')::uuid END
          AND c.deleted_at IS NULL
    ) THEN 'komentar dihapus'
    ELSE ''
END)::text AS reason
FROM notifications n
JOIN users u ON u.id = n.user_id
JOIN work_items i ON i.id = n.item_id
WHERE n.id = sqlc.arg(notification_id)::uuid;

-- name: CancelClaimedEmail :execrows
-- Cancels a claimed row before sending (same shape as CancelUnsentRequesterEmails).
UPDATE email_outbox
SET status = 'failed', last_error = 'dibatalkan: ' || sqlc.arg(reason)::text, claim_token = NULL
WHERE id = sqlc.arg(id) AND status = 'sending' AND claim_token = sqlc.arg(claim_token)::uuid;

-- name: RedactOldFailedEmails :execrows
-- Failed rows keep their body for Resend; after the retention window the body
-- (which may carry raw token links) is replaced, metadata kept.
UPDATE email_outbox
SET html = sqlc.arg(redacted)::text, text = sqlc.arg(redacted)::text
WHERE status = 'failed' AND created_at < sqlc.arg(cutoff)::timestamptz
  AND (html <> sqlc.arg(redacted)::text OR text <> sqlc.arg(redacted)::text);

-- name: CountRecentCancelledEmailsTo :one
-- The requester "cancelled" emails queued to one address since
-- sqlc.arg(since) (the per-recipient throttle, AppSec L2;
-- email_outbox_cancelled_to_idx). to_email is citext: case is ignored.
SELECT count(*)::int AS n FROM email_outbox
WHERE kind = 'cancelled' AND to_email = sqlc.arg(to_email) AND created_at > sqlc.arg(since)::timestamptz;

-- name: LockRequesterMail :exec
-- Serialises the throttle check and the insert of one recipient's
-- "cancelled" emails across projects. Taken last (after the project and item
-- locks), and nothing else takes it.
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, hashtext(lower(sqlc.arg(to_email)::text)));
