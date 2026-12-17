-- name: EnqueueEmail :execrows
INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id, actor_user_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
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
-- A notification targets an item or a page (0027), so both are LEFT JOINs:
-- an inner join on work_items would return no row for a page notification
-- and cancel every page email as "notifikasi tidak ada". No row = the
-- notification is gone (user, item or page deleted, cascade). Plain reads,
-- no locks (the worker already holds the outbox row). page_mentioned follows
-- the 'mentioned' preference (notify.EmailPreferenceKind). Visibility fails
-- closed when no project resolves.
SELECT (CASE
    WHEN i.deleted_at IS NOT NULL THEN 'task dihapus'
    WHEN pg.deleted_at IS NOT NULL THEN 'halaman dihapus'
    WHEN u.deactivated_at IS NOT NULL THEN 'penerima nonaktif'
    WHEN NOT COALESCE(pm_can_view_project(COALESCE(i.project_id, pg.project_id), u.id), false)
        THEN 'penerima tidak lagi bisa melihat proyek'
    WHEN NOT ((CASE n.kind WHEN 'page_mentioned' THEN 'mentioned' ELSE n.kind END) = ANY(u.email_notify_kinds))
        THEN 'jenis email dimatikan'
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
LEFT JOIN work_items i ON i.id = n.item_id
LEFT JOIN pages pg ON pg.id = n.page_id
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

-- name: CountRecentRequesterMailTo :one
-- The requester emails of one kind ("cancelled" or "developer_reply")
-- queued since sqlc.arg(since) to one inbox, matched by its key (lower case,
-- "+tag" folded: workflow.MailKey computes the same in Go). The expression
-- and the kind list match email_outbox_requester_key_idx.
SELECT count(*)::int AS n FROM email_outbox
WHERE kind IN ('cancelled', 'developer_reply') AND kind = sqlc.arg(kind)::text
  AND lower(regexp_replace(to_email::text, '\+[^@]*@', '@')) = sqlc.arg(mail_key)::text
  AND created_at > sqlc.arg(since)::timestamptz;

-- name: CountRecentRequesterMailBy :one
-- The "cancelled" and "developer_reply" emails one member triggered since
-- sqlc.arg(since) (the per-actor cap; email_outbox_actor_idx).
SELECT count(*)::int AS n FROM email_outbox
WHERE actor_user_id = sqlc.arg(actor_user_id)::uuid AND kind IN ('cancelled', 'developer_reply')
  AND created_at > sqlc.arg(since)::timestamptz;

-- name: LockRequesterMail :exec
-- Serialises the throttle check and the insert of one inbox's requester
-- emails across projects (key: workflow.MailKey). Taken after the actor's
-- lock, after the project and item locks; only workflow.allowRequesterMail takes it, one inbox at a time in MailKey order (emails.go inboxOrder).
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, hashtext(sqlc.arg(mail_key)::text));

-- name: LockRequesterMailActor :exec
-- Serialises one member's throttled requester emails (the per-actor cap).
-- Taken before LockRequesterMail; only workflow.allowRequesterMail takes it, one inbox at a time in MailKey order (emails.go inboxOrder).
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, hashtext(sqlc.arg(actor_user_id)::uuid::text));

-- name: CountRecentAwaitingTo :one
-- The awaiting_confirmation emails (a normal round's and the ones that join
-- a requester to a pending round) queued since sqlc.arg(since) to one inbox,
-- matched by its key as in CountRecentRequesterMailTo. The expression and
-- the kind match email_outbox_awaiting_key_idx.
SELECT count(*)::int AS n FROM email_outbox
WHERE kind = 'awaiting_confirmation'
  AND lower(regexp_replace(to_email::text, '\+[^@]*@', '@')) = sqlc.arg(mail_key)::text
  AND created_at > sqlc.arg(since)::timestamptz;

-- name: CountRecentAwaitingBy :one
-- The awaiting_confirmation emails one member triggered by adding requesters
-- to a pending round since sqlc.arg(since) (only those rows carry
-- actor_user_id; a normal round's do not; email_outbox_awaiting_actor_idx).
SELECT count(*)::int AS n FROM email_outbox
WHERE actor_user_id = sqlc.arg(actor_user_id)::uuid AND kind = 'awaiting_confirmation'
  AND created_at > sqlc.arg(since)::timestamptz;
