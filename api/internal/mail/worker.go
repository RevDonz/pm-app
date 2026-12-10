package mail

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
)

const (
	maxAttempts  = 8
	maxBackoff   = time.Hour
	baseBackoff  = time.Minute
	pollInterval = 5 * time.Second
	sendTimeout  = 60 * time.Second
)

// Sender delivers one email.
type Sender interface {
	Send(ctx context.Context, to, subject, html, text string) error
}

// StatusFunc is called, in the same transaction that records the outcome, with
// status "sent", "retrying" or "failed".
type StatusFunc func(ctx context.Context, tx pgx.Tx, outboxID uuid.UUID, itemID *uuid.UUID, status string) error

// Worker drains the outbox. Several workers may run at once.
type Worker struct {
	pool     *pgxpool.Pool
	sender   Sender
	onStatus StatusFunc
}

// NewWorker returns a Worker. onStatus may be nil.
func NewWorker(pool *pgxpool.Pool, sender Sender, onStatus StatusFunc) *Worker {
	return &Worker{pool: pool, sender: sender, onStatus: onStatus}
}

// backoff is the wait after the k-th failed attempt: 1m * 2^(k-1), capped at 1h.
func backoff(k int) time.Duration {
	d := baseBackoff
	for i := 1; i < k && d < maxBackoff; i++ {
		d *= 2
	}
	return min(d, maxBackoff)
}

// RunOnce claims up to 20 due rows, sends them and records the outcomes. It
// returns the number of rows processed.
func (w *Worker) RunOnce(ctx context.Context) (int, error) {
	var claimed []dbq.ClaimEmailsRow
	err := db.WithTx(ctx, w.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		claimed, err = dbq.New(tx).ClaimEmails(ctx)
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("mail: claim: %w", err)
	}
	for _, row := range claimed {
		if ctx.Err() != nil {
			// Leased rows are re-claimed after the lease expires.
			return len(claimed), ctx.Err()
		}
		sctx, cancel := context.WithTimeout(ctx, sendTimeout)
		sendErr := w.sender.Send(sctx, row.ToEmail, row.Subject, row.Html, row.Text)
		cancel()
		if err := w.record(ctx, row, sendErr); err != nil {
			slog.Error("mail: record outcome", "outbox_id", row.ID, "err", err)
		}
	}
	return len(claimed), nil
}

func (w *Worker) record(ctx context.Context, row dbq.ClaimEmailsRow, sendErr error) error {
	return db.WithTx(ctx, w.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		status := "sent"
		if sendErr == nil {
			if err := q.MarkEmailSent(ctx, row.ID); err != nil {
				return err
			}
		} else {
			k := int(row.Attempts) + 1
			dbStatus, delay := "queued", backoff(k)
			status = "retrying"
			if k >= maxAttempts {
				dbStatus, delay, status = "failed", 0, "failed"
			}
			slog.Warn("mail: send failed", "outbox_id", row.ID, "attempt", k, "status", status, "err", sendErr)
			if err := q.MarkEmailAttemptFailed(ctx, dbq.MarkEmailAttemptFailedParams{
				ID: row.ID, Status: dbStatus, LastError: sendErr.Error(), DelaySeconds: delay.Seconds(),
			}); err != nil {
				return err
			}
		}
		if w.onStatus != nil {
			return w.onStatus(ctx, tx, row.ID, row.ItemID, status)
		}
		return nil
	})
}

// Run polls every 5 seconds until ctx is cancelled.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(pollInterval)
	defer t.Stop()
	for {
		for {
			n, err := w.RunOnce(ctx)
			if err != nil {
				if ctx.Err() == nil {
					slog.Error("mail: worker", "err", err)
				}
				break
			}
			if n < 20 {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
