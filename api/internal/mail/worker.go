package mail

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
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
	// recordTimeout bounds writing an outcome, which must outlive a cancelled
	// ctx (shutdown mid-send): a lost outcome means a second send after the lease.
	recordTimeout = 10 * time.Second
	// notifKeyPrefix is the dedupe_key prefix of notification emails.
	notifKeyPrefix = "notif:"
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
	sendTO   time.Duration
}

// NewWorker returns a Worker. onStatus may be nil.
func NewWorker(pool *pgxpool.Pool, sender Sender, onStatus StatusFunc) *Worker {
	return &Worker{pool: pool, sender: sender, onStatus: onStatus, sendTO: SMTPTimeout}
}

// SetSendTimeout overrides the per-send deadline (tests).
func (w *Worker) SetSendTimeout(d time.Duration) *Worker {
	w.sendTO = d
	return w
}

// blockReason returns why a claimed notification email must not be sent now
// (” = send). ok=false means the check itself failed: the caller must neither
// send nor record anything, so the row is retried when its lease expires.
// Other kinds and keys that are not notif:<uuid> send as before. A well-formed
// key whose notification row is gone means its user, item or page was deleted
// (the FKs cascade), so the email is cancelled. Page notifications (0027) are
// re-checked like item ones; a soft-deleted page cancels with "halaman dihapus".
func (w *Worker) blockReason(ctx context.Context, row dbq.ClaimEmailsRow) (reason string, ok bool) {
	if row.Kind != "notification" || !strings.HasPrefix(row.DedupeKey, notifKeyPrefix) {
		return "", true
	}
	nid, err := uuid.Parse(strings.TrimPrefix(row.DedupeKey, notifKeyPrefix))
	if err != nil {
		return "", true
	}
	reason, err = dbq.New(w.pool).NotificationEmailBlock(ctx, nid)
	if errors.Is(err, pgx.ErrNoRows) {
		return "notifikasi tidak ada", true
	}
	if err != nil {
		slog.Error("mail: notification re-check failed, leaving row leased (retried after lease)", "outbox_id", row.ID, "err", err)
		return "", false
	}
	return reason, true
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
// returns the number of rows claimed.
func (w *Worker) RunOnce(ctx context.Context) (int, error) {
	token, err := uuid.NewV7()
	if err != nil {
		return 0, err
	}
	var claimed []dbq.ClaimEmailsRow
	err = db.WithTx(ctx, w.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		claimed, err = dbq.New(tx).ClaimEmails(ctx, token)
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("mail: claim: %w", err)
	}
	// RETURNING order is unspecified; send oldest first (UUIDv7 ids sort by creation).
	slices.SortFunc(claimed, func(a, b dbq.ClaimEmailsRow) int { return bytes.Compare(a.ID[:], b.ID[:]) })
	for _, row := range claimed {
		if ctx.Err() != nil {
			// Leased rows are re-claimed after the lease expires.
			return len(claimed), ctx.Err()
		}
		// The batch lease may have run down while earlier rows were sent:
		// re-extend, and skip the row if another worker has taken it over.
		n, err := dbq.New(w.pool).ExtendEmailLease(ctx, dbq.ExtendEmailLeaseParams{ID: row.ID, ClaimToken: &token})
		if err != nil {
			slog.Error("mail: extend lease", "outbox_id", row.ID, "err", err)
			continue
		}
		if n == 0 {
			slog.Warn("mail: lost lease before send, skipping", "outbox_id", row.ID)
			continue
		}
		reason, ok := w.blockReason(ctx, row)
		if !ok {
			continue
		}
		if reason != "" {
			if _, err := dbq.New(w.pool).CancelClaimedEmail(ctx, dbq.CancelClaimedEmailParams{ID: row.ID, Reason: reason, ClaimToken: token}); err != nil {
				slog.Error("mail: cancel", "outbox_id", row.ID, "err", err)
			}
			continue
		}
		sctx, cancel := context.WithTimeout(ctx, w.sendTO)
		sendErr := w.sender.Send(sctx, row.ToEmail, row.Subject, row.Html, row.Text)
		cancel()
		w.recordWithFallback(ctx, row, token, sendErr)
	}
	return len(claimed), nil
}

// hookError marks an error returned by the onStatus callback.
type hookError struct{ error }

// recordWithFallback records the outcome with the onStatus hook; if the hook
// itself fails, it records the outcome again without it so a send result is
// never lost (and a failing hook cannot cause endless resends).
func (w *Worker) recordWithFallback(ctx context.Context, row dbq.ClaimEmailsRow, token uuid.UUID, sendErr error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()
	err := w.record(ctx, row, token, sendErr, true)
	var he hookError
	if errors.As(err, &he) {
		slog.Error("mail: onStatus failed, recording outcome without it", "outbox_id", row.ID, "err", he.error)
		err = w.record(ctx, row, token, sendErr, false)
	}
	if err != nil {
		slog.Error("mail: record outcome", "outbox_id", row.ID, "err", err)
	}
}

func (w *Worker) record(ctx context.Context, row dbq.ClaimEmailsRow, token uuid.UUID, sendErr error, hook bool) error {
	return db.WithTx(ctx, w.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		status := "sent"
		var n int64
		var err error
		if sendErr == nil {
			n, err = q.MarkEmailSent(ctx, dbq.MarkEmailSentParams{ID: row.ID, ClaimToken: token, Redacted: RedactedBody})
		} else {
			k := int(row.Attempts) + 1
			dbStatus, delay := "queued", backoff(k)
			status = "retrying"
			if k >= maxAttempts {
				dbStatus, delay, status = "failed", 0, "failed"
			}
			slog.Warn("mail: send failed", "outbox_id", row.ID, "attempt", k, "status", status, "err", sendErr)
			n, err = q.MarkEmailAttemptFailed(ctx, dbq.MarkEmailAttemptFailedParams{
				ID: row.ID, Status: dbStatus, LastError: sendErr.Error(), DelaySeconds: delay.Seconds(), ClaimToken: token,
			})
		}
		if err != nil {
			return err
		}
		if n == 0 {
			slog.Warn("mail: lost lease before recording outcome, skipping", "outbox_id", row.ID)
			return nil
		}
		if hook && w.onStatus != nil {
			if err := w.onStatus(ctx, tx, row.ID, row.ItemID, status); err != nil {
				return hookError{err}
			}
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
