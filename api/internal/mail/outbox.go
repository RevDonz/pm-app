package mail

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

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
	Data      any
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
		Subject: subject, Html: html, Text: text, ItemID: m.ItemID,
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
