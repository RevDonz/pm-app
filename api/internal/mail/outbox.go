package mail

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
)

// ErrNotFound is returned by Resend for an unknown outbox id.
var ErrNotFound = errors.New("mail: outbox row not found")

// Message is one email to enqueue. Data must be the typed struct for Kind.
type Message struct {
	Kind      string
	To        string
	DedupeKey string
	ItemID    *uuid.UUID
	// ActorUserID is the member who triggered the email (nil: the system);
	// the requester-mail throttle counts by it.
	ActorUserID *uuid.UUID
	Data        any
}

// Enqueue renders m and inserts it into the outbox inside tx. A repeated
// DedupeKey is a no-op.
func Enqueue(ctx context.Context, tx pgx.Tx, r *Renderer, m Message) error {
	if m.To == "" || m.DedupeKey == "" {
		return errors.New("mail: To and DedupeKey are required")
	}
	subject, html, text, err := r.Render(m.Kind, m.Data)
	if err != nil {
		return err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	_, err = dbq.New(tx).EnqueueEmail(ctx, dbq.EnqueueEmailParams{
		ID: id, Kind: m.Kind, ToEmail: m.To, DedupeKey: m.DedupeKey,
		Subject: subject, Html: html, Text: text, ItemID: m.ItemID, ActorUserID: m.ActorUserID,
	})
	if err != nil {
		return fmt.Errorf("mail: enqueue: %w", err)
	}
	return nil
}

// Resend puts an outbox row back in the queue with a fresh attempt budget.
func Resend(ctx context.Context, tx pgx.Tx, outboxID uuid.UUID) error {
	n, err := dbq.New(tx).ResendEmail(ctx, outboxID)
	if err != nil {
		return fmt.Errorf("mail: resend: %w", err)
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// RedactedBody replaces the html and text of a delivered email: its links
// carry raw tokens, and spec §8.3 keeps only token hashes at rest.
const RedactedBody = "(isi email dihapus setelah terkirim)"

const pruneBatchSize = 1000

// PruneSent deletes sent rows delivered before olderThan, in short batches,
// and returns how many it deleted. An item's latest requester email is kept
// (its body is already redacted): it is the item's requester.last_email.
func PruneSent(ctx context.Context, pool *pgxpool.Pool, olderThan time.Time) (int64, error) {
	q := dbq.New(pool)
	var total int64
	for {
		n, err := q.PruneSentEmails(ctx, dbq.PruneSentEmailsParams{
			Cutoff: pgtype.Timestamptz{Time: olderThan, Valid: true}, BatchSize: pruneBatchSize,
		})
		total += n
		if err != nil {
			return total, fmt.Errorf("mail: prune sent: %w", err)
		}
		if n < pruneBatchSize {
			return total, nil
		}
	}
}

// PruneFailed deletes failed rows (their bodies are redacted by then) created
// before olderThan, in short batches, except an item's latest requester email
// (the same rule as PruneSent), and returns how many it deleted. Written as
// plain SQL: the one statement is not worth a sqlc round trip.
func PruneFailed(ctx context.Context, pool *pgxpool.Pool, olderThan time.Time) (int64, error) {
	var total int64
	for {
		tag, err := pool.Exec(ctx, `
			DELETE FROM email_outbox WHERE id IN (
				SELECT o.id FROM email_outbox o
				WHERE o.status = 'failed' AND o.created_at < $1
				  AND NOT (
				    o.item_id IS NOT NULL
				    AND o.kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
				    AND o.id = (
				        SELECT l.id FROM email_outbox l
				        WHERE l.item_id = o.item_id AND l.kind IN ('awaiting_confirmation', 'developer_reply', 'cancelled')
				        ORDER BY l.created_at DESC, l.id DESC LIMIT 1))
				LIMIT $2)`, olderThan, pruneBatchSize)
		if err != nil {
			return total, fmt.Errorf("mail: prune failed: %w", err)
		}
		total += tag.RowsAffected()
		if tag.RowsAffected() < pruneBatchSize {
			return total, nil
		}
	}
}

// FailedEmailRetention is how long a failed row keeps its body for Resend.
const FailedEmailRetention = 30 * 24 * time.Hour

// RedactFailed replaces the body of failed rows (including cancelled ones)
// created before olderThan with RedactedBody; metadata stays.
func RedactFailed(ctx context.Context, pool *pgxpool.Pool, olderThan time.Time) (int64, error) {
	n, err := dbq.New(pool).RedactOldFailedEmails(ctx, dbq.RedactOldFailedEmailsParams{
		Redacted: RedactedBody, Cutoff: pgtype.Timestamptz{Time: olderThan, Valid: true},
	})
	if err != nil {
		return n, fmt.Errorf("mail: redact failed: %w", err)
	}
	return n, nil
}
